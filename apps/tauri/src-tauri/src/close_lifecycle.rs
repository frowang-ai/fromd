//! Native lifecycle policy, independent of AppKit/Tauri so both OS paths can be
//! exercised on every build host. Saved is sent only after a successful checkpoint.
use std::time::{Duration, Instant};

const RETRY_AFTER: Duration = Duration::from_secs(10);

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(super) struct CloseState {
    closing: bool,
    close_confirmed: bool,
    exit_requested: bool,
    listener_ready: bool,
    dispatched_at: Option<Instant>,
}
#[derive(Debug, Clone, Copy)]
pub(super) enum CloseEvent {
    Requested { exit: bool, now: Instant },
    Saved { macos: bool },
    UpdateLaunched,
    ListenerReady { now: Instant },
    ListenerDetached,
    Cancel,
}
#[derive(Debug, PartialEq, Eq)]
pub(super) enum CloseAction { Allow, Wait, RequestSave, Hide, Close, Exit }
impl CloseState {
    fn clear_request(&mut self) {
        *self = Self { listener_ready: self.listener_ready, ..Self::default() };
    }
    fn dispatch_pending(&mut self, now: Instant) -> CloseAction {
        let can_dispatch = match self.dispatched_at {
            None => true,
            Some(previous) => now.saturating_duration_since(previous) >= RETRY_AFTER,
        };
        if self.closing && !self.close_confirmed && self.listener_ready && can_dispatch {
            self.dispatched_at = Some(now);
            CloseAction::RequestSave
        } else { CloseAction::Wait }
    }
    pub(super) fn apply(&mut self, event: CloseEvent) -> CloseAction {
        match event {
            CloseEvent::Requested { exit, now } => {
                if self.close_confirmed { return CloseAction::Allow; }
                self.exit_requested |= exit;
                self.closing = true;
                self.dispatch_pending(now)
            }
            CloseEvent::Saved { macos } => {
                if !self.closing || self.dispatched_at.is_none() { return CloseAction::Wait; }
                if self.exit_requested {
                    self.close_confirmed = true;
                    CloseAction::Exit
                } else if macos {
                    // Hiding is not final termination: a new close or Quit must
                    // request another save, including edits made after Dock reopen.
                    self.clear_request();
                    CloseAction::Hide
                } else {
                    self.close_confirmed = true;
                    CloseAction::Close
                }
            }
            CloseEvent::UpdateLaunched => {
                self.close_confirmed = true;
                CloseAction::Exit
            }
            CloseEvent::ListenerReady { now } => {
                self.listener_ready = true;
                self.dispatch_pending(now)
            }
            CloseEvent::ListenerDetached => {
                // A new frontend must reclaim pending intent; never discard an
                // early close/Quit just because the old window disappeared.
                self.listener_ready = false;
                self.dispatched_at = None;
                CloseAction::Wait
            }
            CloseEvent::Cancel => { self.clear_request(); CloseAction::Wait }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn listening() -> (CloseState, Instant) {
        let now = Instant::now();
        let mut state = CloseState::default();
        assert_eq!(state.apply(CloseEvent::ListenerReady { now }), CloseAction::Wait);
        (state, now)
    }
    #[test]
    fn update_launch_allows_exit_without_a_second_save_request() {
        let (mut state, now) = listening();
        assert_eq!(state.apply(CloseEvent::UpdateLaunched), CloseAction::Exit);
        assert_eq!(state.apply(CloseEvent::Requested { exit: true, now }), CloseAction::Allow);
    }
    #[test]
    fn early_close_waits_until_a_listener_can_receive_it() {
        let now = Instant::now();
        let mut state = CloseState::default();
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::Requested { exit: true, now }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::ListenerReady { now }), CloseAction::RequestSave);
        assert_eq!(state.apply(CloseEvent::ListenerReady { now }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::Saved { macos: true }), CloseAction::Exit);
    }
    #[test]
    fn early_window_close_is_claimed_once_and_keeps_listener_after_hiding() {
        let now = Instant::now();
        let mut state = CloseState::default();
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::Saved { macos: true }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::ListenerReady { now }), CloseAction::RequestSave);
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::Saved { macos: true }), CloseAction::Hide);
        assert_eq!(state, listening().0);
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::RequestSave);
    }
    #[test]
    fn recreated_listener_reclaims_pending_quit_without_losing_exit_intent() {
        let (mut state, now) = listening();
        assert_eq!(state.apply(CloseEvent::Requested { exit: true, now }), CloseAction::RequestSave);
        state.apply(CloseEvent::ListenerDetached);
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::ListenerReady { now }), CloseAction::RequestSave);
        assert_eq!(state.apply(CloseEvent::ListenerReady { now }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::Saved { macos: true }), CloseAction::Exit);
    }
    #[test]
    fn cancelled_early_request_is_not_replayed_on_registration() {
        let now = Instant::now();
        let mut state = CloseState::default();
        state.apply(CloseEvent::Requested { exit: true, now });
        state.apply(CloseEvent::Cancel);
        assert_eq!(state.apply(CloseEvent::ListenerReady { now }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::RequestSave);
        assert_eq!(state.apply(CloseEvent::Saved { macos: false }), CloseAction::Close);
    }
    #[test]
    fn windows_close_waits_for_save_then_allows_window_and_process_exit() {
        let (mut state, now) = listening();
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::RequestSave);
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::Saved { macos: false }), CloseAction::Close);
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::Allow);
        assert_eq!(state.apply(CloseEvent::Requested { exit: true, now }), CloseAction::Allow);
    }
    #[test]
    fn macos_red_close_hides_and_each_reopen_close_and_quit_requires_a_new_save() {
        let (mut state, now) = listening();
        for _ in 0..2 {
            assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::RequestSave);
            assert_eq!(state.apply(CloseEvent::Saved { macos: true }), CloseAction::Hide);
            assert_eq!(state, listening().0);
        }
        assert_eq!(state.apply(CloseEvent::Requested { exit: true, now }), CloseAction::RequestSave);
        assert_eq!(state.apply(CloseEvent::Saved { macos: true }), CloseAction::Exit);
        assert_eq!(state.apply(CloseEvent::Requested { exit: true, now }), CloseAction::Allow);
    }
    #[test]
    fn quit_during_pending_window_save_promotes_intent_without_duplicate_save() {
        let (mut state, now) = listening();
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::RequestSave);
        assert_eq!(state.apply(CloseEvent::Requested { exit: true, now }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::Saved { macos: true }), CloseAction::Exit);
    }
    #[test]
    fn stalled_close_request_can_retry_after_timeout_without_losing_exit_intent() {
        let (mut state, now) = listening();
        assert_eq!(state.apply(CloseEvent::Requested { exit: true, now }), CloseAction::RequestSave);
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now: now + Duration::from_secs(5) }), CloseAction::Wait);
        assert_eq!(state.apply(CloseEvent::Requested { exit: false, now: now + RETRY_AFTER }), CloseAction::RequestSave);
        assert_eq!(state.apply(CloseEvent::Saved { macos: false }), CloseAction::Exit);
    }
    #[test]
    fn cancel_or_failed_native_action_resets_all_intent_and_allows_retry() {
        for macos in [false, true] {
            let (mut state, now) = listening();
            state.apply(CloseEvent::Requested { exit: true, now });
            state.apply(CloseEvent::Cancel);
            assert_eq!(state, listening().0);
            assert_eq!(state.apply(CloseEvent::Saved { macos }), CloseAction::Wait);
            assert_eq!(state.apply(CloseEvent::Requested { exit: false, now }), CloseAction::RequestSave);
            assert_eq!(state.apply(CloseEvent::Saved { macos }), if macos { CloseAction::Hide } else { CloseAction::Close });
            state.apply(CloseEvent::Cancel);
            assert_eq!(state.apply(CloseEvent::Requested { exit: true, now }), CloseAction::RequestSave);
        }
    }
}
