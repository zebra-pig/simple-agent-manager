//! The project list: one cursor page per user intent.

use crate::api::{Project, ProjectPage};
use crate::error::UserError;
use crate::pagination::{append_unique, Pager, PaginationState};
use crate::session::seg;

#[derive(Debug, Clone, Default, PartialEq, uniffi::Record)]
pub struct ProjectListState {
    pub projects: Vec<Project>,
    pub loading: bool,
    pub pagination: PaginationState,
    pub error: Option<UserError>,
}

observable!(ProjectListViewModel, ProjectListState, ProjectListObserver, Pager<String>);

#[uniffi::export(async_runtime = "tokio")]
impl ProjectListViewModel {
    pub async fn load(&self) {
        self.read_page(true).await;
    }

    pub async fn load_more(&self) {
        self.read_page(false).await;
    }

    pub fn reset(&self) {
        self.update_data(|s, pager| {
            let generation = pager.restart(); // invalidate outstanding responses
            pager.finish(generation);
            pager.next = None;
            *s = ProjectListState::default();
        });
    }
}

impl ProjectListViewModel {
    async fn read_page(&self, first: bool) {
        let mut request = None;
        self.update_data(|s, pager| {
            if first {
                request = Some((pager.restart(), None));
                s.loading = true;
                s.pagination.loading_more = false;
            } else if !s.loading {
                request = pager.begin().map(|(g, c)| (g, Some(c)));
                if request.is_some() {
                    s.pagination.loading_more = true;
                }
            }
        });
        let Some((generation, cursor)) = request else { return };
        let path = match &cursor {
            Some(c) => format!("/api/projects?cursor={}", seg(c)),
            None => "/api/projects".to_owned(),
        };
        let result = self.app.get::<ProjectPage>(&path).await;
        self.update_data(|s, pager| {
            if !pager.finish(generation) {
                return;
            }
            s.loading = false;
            s.pagination.loading_more = false;
            match result {
                Ok(page) => {
                    let next = page.next_cursor.filter(|c| !c.is_empty());
                    if !pager.advance(next.clone()) {
                        s.error = Some(UserError::from(&crate::error::CoreError::Unexpected("project pagination made no progress".into())));
                        return;
                    }
                    if first {
                        s.projects.clear();
                    }
                    append_unique(&mut s.projects, page.projects, |r| &r.id);
                    s.pagination.has_more = next.is_some();
                    s.error = None;
                }
                Err(e) => s.error = Some(UserError::from(&e)),
            }
        });
    }
}
