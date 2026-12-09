//! Shared admission and stale-response protection for incremental lists.
//! A failed page keeps its continuation, so retry never discards visible rows.

#[derive(Debug, Clone, Default, PartialEq, uniffi::Record)]
pub struct PaginationState {
    pub has_more: bool,
    pub loading_more: bool,
}

pub(crate) struct Pager<C> {
    generation: u64,
    busy: bool,
    pub next: Option<C>,
    seen: std::collections::HashSet<C>,
}

impl<C> Default for Pager<C> {
    fn default() -> Self {
        Self { generation: 0, busy: false, next: None, seen: Default::default() }
    }
}

impl<C: Clone + Eq + std::hash::Hash> Pager<C> {
    pub fn restart(&mut self) -> u64 {
        self.generation += 1;
        self.seen.clear();
        self.busy = true;
        self.generation
    }

    pub fn begin(&mut self) -> Option<(u64, C)> {
        if self.busy {
            return None;
        }
        let next = self.next.clone()?;
        self.busy = true;
        Some((self.generation, next))
    }

    pub fn finish(&mut self, generation: u64) -> bool {
        if generation != self.generation {
            return false;
        }
        self.busy = false;
        true
    }

    /// Reject repeated/cyclic cursors without consuming the retry position.
    pub fn advance(&mut self, next: Option<C>) -> bool {
        if next.as_ref().is_some_and(|c| self.seen.contains(c)) {
            return false;
        }
        if let Some(c) = &next {
            self.seen.insert(c.clone());
        }
        self.next = next;
        true
    }

    pub fn idle(&self) -> bool {
        !self.busy
    }
}

pub(crate) fn append_unique<T>(rows: &mut Vec<T>, incoming: Vec<T>, id: impl Fn(&T) -> &str) {
    let mut seen: std::collections::HashSet<String> = rows.iter().map(|r| id(r).to_owned()).collect();
    rows.extend(incoming.into_iter().filter(|r| seen.insert(id(r).to_owned())));
}
