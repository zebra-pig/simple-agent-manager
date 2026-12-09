//! Real public intents and HTTP contracts for shared incremental-list behavior.
mod common;
use common::{serve, MemoryStore};
use sam_core::{App, Credentials, ProjectListViewModel, ProjectViewModel};
use serde_json::json;
use std::sync::{Arc, Mutex};

fn app(server: String) -> Arc<App> {
    App::new(
        Box::new(MemoryStore(Arc::new(Mutex::new(Some(Credentials { server_url: server, session_cookie: "session=test".into() }))))),
        None,
    )
}

#[tokio::test]
async fn ten_thousand_sessions_are_available_in_windows_without_delaying_first_load() {
    let reads = Arc::new(Mutex::new(Vec::new()));
    let log = reads.clone();
    let server = serve(Arc::new(move |r| {
        assert_eq!(r.header("cookie").as_deref(), Some("session=test"));
        if r.path.contains("/sessions?") {
            let offset: usize = r.path.split("offset=").nth(1).unwrap_or("0").parse().unwrap();
            log.lock().unwrap().push(offset);
            let rows: Vec<_> = (offset..offset + 50).map(|i| json!({"id":format!("s{i}"), "startedAt":10000-i})).collect();
            (200, json!({"sessions":rows, "hasMore":offset + 50 < 10000}).to_string())
        } else if r.path.ends_with("/agent-profiles") {
            (200, r#"{"items":[]}"#.into())
        } else {
            (200, "{}".into())
        }
    }))
    .await;
    let vm = ProjectViewModel::new(app(server));
    vm.load("p".into()).await;
    assert_eq!(*reads.lock().unwrap(), vec![0]);
    assert_eq!(vm.state().sessions.len(), 50);
    vm.search_sessions("s9999".into());
    assert!(vm.state().matching_sessions.is_empty());
    for _ in 1..200 {
        vm.load_more().await;
    }
    assert_eq!(vm.state().sessions.len(), 10000);
    assert_eq!(vm.state().matching_sessions[0].id, "s9999");
    assert!(!vm.state().pagination.has_more);
    vm.load_more().await;
    assert_eq!(reads.lock().unwrap().len(), 200);
    vm.refresh().await;
    assert!(!vm.state().pagination.has_more, "an unchanged poll must preserve exhaustion");
    vm.load_more().await;
    assert_eq!(reads.lock().unwrap().len(), 201, "refresh must not restart an exhausted traversal");
}

#[tokio::test]
async fn project_cursors_are_incremental_retryable_and_not_truncated_at_ten_pages() {
    let fail = Arc::new(Mutex::new(true));
    let reads = Arc::new(Mutex::new(Vec::new()));
    let (remote_fail, log) = (fail.clone(), reads.clone());
    let server = serve(Arc::new(move |r| {
        log.lock().unwrap().push(r.path.clone());
        let page: usize = r.path.split("cursor=").nth(1).unwrap_or("0").parse().unwrap();
        if page == 1 && *remote_fail.lock().unwrap() {
            return (503, "{}".into());
        }
        (
            200,
            json!({"projects":[{"id":format!("p{page}"), "name":"Project"}],
            "nextCursor": if page < 12 { Some((page+1).to_string()) } else { None }})
            .to_string(),
        )
    }))
    .await;
    let vm = ProjectListViewModel::new(app(server));
    vm.load().await;
    assert_eq!(vm.state().projects.len(), 1);
    assert_eq!(reads.lock().unwrap().len(), 1);
    vm.load_more().await;
    assert!(vm.state().error.is_some());
    assert_eq!(vm.state().projects.len(), 1);
    assert!(!vm.state().pagination.loading_more);
    *fail.lock().unwrap() = false;
    // Both callers reach the real intent, but only one owns the HTTP page.
    tokio::join!(vm.load_more(), vm.load_more());
    assert_eq!(vm.state().projects.len(), 2);
    for _ in 2..13 {
        vm.load_more().await;
    }
    assert_eq!(vm.state().projects.len(), 13);
    assert!(!vm.state().pagination.has_more);
    vm.load_more().await;
    assert_eq!(reads.lock().unwrap().len(), 14); // 13 pages + one failed attempt
}

#[tokio::test]
async fn cyclic_project_cursor_preserves_rows_and_reports_failure() {
    let server = serve(Arc::new(|r| {
        let next = if r.path.ends_with("cursor=a") { "b" } else { "a" };
        (200, json!({"projects":[{"id":r.path, "name":"Project"}], "nextCursor":next}).to_string())
    }))
    .await;
    let vm = ProjectListViewModel::new(app(server));
    vm.load().await;
    vm.load_more().await;
    assert_eq!(vm.state().projects.len(), 2);
    vm.load_more().await;
    assert!(vm.state().error.is_some());
    assert!(!vm.state().pagination.loading_more);
    assert_eq!(vm.state().projects.len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reset_invalidates_an_inflight_project_append() {
    use std::sync::Condvar;
    use std::time::Duration;
    let release = Arc::new((Mutex::new(false), Condvar::new()));
    let remote_release = release.clone();
    let (started, received) = std::sync::mpsc::channel();
    let server = serve(Arc::new(move |r| {
        if r.path.contains("cursor=") {
            started.send(()).unwrap();
            tokio::task::block_in_place(|| {
                let (lock, signal) = &*remote_release;
                let (_guard, timeout) = signal.wait_timeout_while(lock.lock().unwrap(), Duration::from_secs(5), |ready| !*ready).unwrap();
                assert!(!timeout.timed_out());
            });
        }
        (200, json!({"projects":[{"id":"p", "name":"Project"}], "nextCursor":"next"}).to_string())
    }))
    .await;
    let vm = ProjectListViewModel::new(app(server));
    vm.load().await;
    let pending_vm = vm.clone();
    let pending = tokio::spawn(async move { pending_vm.load_more().await });
    tokio::task::spawn_blocking(move || received.recv_timeout(Duration::from_secs(5))).await.unwrap().unwrap();
    vm.reset();
    let (lock, signal) = &*release;
    *lock.lock().unwrap() = true;
    signal.notify_all();
    pending.await.unwrap();
    assert!(vm.state().projects.is_empty());
    assert!(!vm.state().pagination.has_more);
    assert!(!vm.state().pagination.loading_more);
}

#[tokio::test]
async fn empty_filtered_server_windows_advance_by_requested_size() {
    let reads = Arc::new(Mutex::new(Vec::new()));
    let log = reads.clone();
    let server = serve(Arc::new(move |r| {
        if r.path.contains("/sessions?") {
            log.lock().unwrap().push(r.path.clone());
            if r.path.ends_with("offset=100") {
                (200, json!({"sessions":[{"id":"valid"}], "hasMore":false}).to_string())
            } else {
                (200, json!({"sessions":[], "hasMore":true}).to_string())
            }
        } else if r.path.ends_with("/agent-profiles") {
            (200, r#"{"items":[]}"#.into())
        } else {
            (200, "{}".into())
        }
    }))
    .await;
    let vm = ProjectViewModel::new(app(server));
    vm.load("p".into()).await;
    assert!(vm.state().pagination.has_more);
    vm.load_more().await;
    assert!(vm.state().sessions.is_empty());
    vm.load_more().await;
    assert_eq!(vm.state().sessions[0].id, "valid");
    assert_eq!(
        *reads.lock().unwrap(),
        vec![
            "/api/projects/p/sessions?limit=50",
            "/api/projects/p/sessions?limit=50&offset=50",
            "/api/projects/p/sessions?limit=50&offset=100",
        ]
    );
}

#[tokio::test]
async fn refresh_discovers_a_new_continuation_without_reloading_profiles() {
    let grown = Arc::new(Mutex::new(false));
    let remote_grown = grown.clone();
    let server = serve(Arc::new(move |r| {
        if r.path.ends_with("offset=50") {
            (200, json!({"sessions":[{"id":"middle"}], "hasMore":false}).to_string())
        } else if r.path.contains("/sessions?") {
            if *remote_grown.lock().unwrap() {
                let rows: Vec<_> = (0..50).map(|i| json!({"id":format!("new{i}")})).collect();
                (200, json!({"sessions":rows, "hasMore":true}).to_string())
            } else {
                (200, json!({"sessions":[{"id":"old"}], "hasMore":false}).to_string())
            }
        } else if r.path.ends_with("/agent-profiles") {
            (200, r#"{"items":[]}"#.into())
        } else {
            (200, "{}".into())
        }
    }))
    .await;
    let vm = ProjectViewModel::new(app(server));
    vm.load("p".into()).await;
    assert!(!vm.state().pagination.has_more);
    *grown.lock().unwrap() = true;
    vm.refresh().await;
    assert!(vm.state().pagination.has_more);
    assert!(vm.state().sessions.iter().any(|s| s.id == "old"));
    vm.load_more().await;
    assert!(vm.state().sessions.iter().any(|s| s.id == "middle"));
    assert!(!vm.state().pagination.has_more);
}
