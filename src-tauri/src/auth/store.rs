//! Persistence of tokens in the OS keychain (Windows Credential Manager here).
//! Stored as a JSON blob under a single account entry.
//!
//! Under `cfg(test)` the same API is backed by process memory so the session
//! lifecycle tests never touch the real credential store.

#[cfg(not(test))]
pub use keychain::{clear, load, save};
#[cfg(test)]
pub use memory::{clear, hold_next_load, load, reset, save};

#[cfg(not(test))]
mod keychain {
    use super::super::tokens::Tokens;
    use crate::error::Error;
    use crate::KEYRING_SERVICE;

    const TOKENS_ACCOUNT: &str = "spotify-tokens";

    fn entry() -> Result<keyring::Entry, Error> {
        Ok(keyring::Entry::new(KEYRING_SERVICE, TOKENS_ACCOUNT)?)
    }

    pub fn save(tokens: &Tokens) -> Result<(), Error> {
        let json = serde_json::to_string(tokens)?;
        entry()?.set_password(&json)?;
        Ok(())
    }

    pub fn load() -> Result<Option<Tokens>, Error> {
        match entry()?.get_password() {
            Ok(json) => Ok(Some(serde_json::from_str(&json)?)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn clear() -> Result<(), Error> {
        match entry()?.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
}

#[cfg(test)]
mod memory {
    use std::sync::mpsc;
    use std::sync::Mutex;

    use super::super::tokens::Tokens;
    use crate::error::Error;

    /// One gate: `load` reports that it has read its value, then blocks until
    /// the test releases it — modelling a keychain read that finished before a
    /// logout but whose result is consumed after it.
    struct LoadGate {
        entered: tokio::sync::oneshot::Sender<()>,
        release: mpsc::Receiver<()>,
    }

    static STORE: Mutex<Option<String>> = Mutex::new(None);
    static LOAD_GATE: Mutex<Option<LoadGate>> = Mutex::new(None);

    pub fn save(tokens: &Tokens) -> Result<(), Error> {
        *STORE.lock().unwrap() = Some(serde_json::to_string(tokens)?);
        Ok(())
    }

    pub fn load() -> Result<Option<Tokens>, Error> {
        let json = STORE.lock().unwrap().clone();
        if let Some(gate) = LOAD_GATE.lock().unwrap().take() {
            let _ = gate.entered.send(());
            let _ = gate.release.recv();
        }
        Ok(json.map(|j| serde_json::from_str(&j)).transpose()?)
    }

    pub fn clear() -> Result<(), Error> {
        *STORE.lock().unwrap() = None;
        Ok(())
    }

    pub fn reset() {
        *STORE.lock().unwrap() = None;
        *LOAD_GATE.lock().unwrap() = None;
    }

    /// Arm the gate for the next `load`. Await the receiver to know the load
    /// has read its value; send (or drop) on the sender to let it return.
    pub fn hold_next_load() -> (tokio::sync::oneshot::Receiver<()>, mpsc::Sender<()>) {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = mpsc::channel();
        *LOAD_GATE.lock().unwrap() = Some(LoadGate {
            entered: entered_tx,
            release: release_rx,
        });
        (entered_rx, release_tx)
    }
}
