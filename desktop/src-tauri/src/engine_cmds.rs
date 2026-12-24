//! The clash engine as Tauri commands (Phase 2): `clashcontrol_engine::native`,
//! the SAME Rust code the browser runs as WASM, on all cores but one. Payloads
//! are raw bytes (`InvokeBody::Raw` in, `ipc::Response` out), never JSON arrays
//! of floats; layout: `clashcontrol_engine::native`, JS side
//! `addons/tauri-bridge.js`.

use std::sync::Mutex;

use clashcontrol_engine::native::{NativeEngine, API_VERSION};
use serde_json::{json, Value};
use tauri::ipc::{InvokeBody, Request, Response};

pub struct EngineState(Mutex<NativeEngine>);

impl EngineState {
    pub fn new() -> Result<EngineState, String> {
        Ok(EngineState(Mutex::new(NativeEngine::new(0)?)))
    }

    fn narrow(&self, body: &[u8]) -> Result<Vec<u8>, String> {
        self.0.lock().map_err(|e| e.to_string())?.narrow(body)
    }

    fn info(&self) -> Result<Value, String> {
        Ok(json!({ "api": API_VERSION, "threads": self.0.lock().map_err(|e| e.to_string())?.threads() }))
    }
}

// async: off the main/UI thread

#[tauri::command]
pub async fn narrow(state: tauri::State<'_, EngineState>, request: Request<'_>) -> Result<Response, String> {
    match request.body() {
        InvokeBody::Raw(body) => state.narrow(body).map(Response::new),
        InvokeBody::Json(_) => Err("expected a raw binary payload".into()),
    }
}

#[tauri::command]
pub async fn engine_info(state: tauri::State<'_, EngineState>) -> Result<Value, String> {
    state.info()
}

/// Every command name above; `build.rs` generates one `allow-<name>`
/// permission per entry and `capabilities/default.json` grants exactly these.
#[cfg(test)]
pub const COMMANDS: &[&str] = &["narrow", "engine_info"];

#[cfg(test)]
mod tests {
    use super::*;
    use clashcontrol_engine::native::request;

    #[test]
    fn commands_answer_and_refuse() {
        let st = EngineState::new().unwrap();
        assert_eq!(st.info().unwrap()["api"], API_VERSION);
        let a = [0., 0., 0., 1., 0., 0., 0., 1., 0.];
        let b = [0.2, 0.2, -1., 0.8, 0.2, -1., 0.5, 0.2, 1.];
        let bx = [0., 0., -1., 1., 1., 1., 0., 0., -1., 1., 1., 1.];
        let out = st.narrow(&request(true, &[], &[(1, bx, &a), (2, bx, &b)], &[(1, 2, 1, 0.), (1, 9, 1, 0.)])).unwrap();
        let first = |i: usize| f64::from_le_bytes(out[i * 136..i * 136 + 8].try_into().unwrap());
        assert_eq!((out.len(), first(0), first(1)), (272, 3., 0.), "a hit, and an unknown id that is no miss");
        assert!(st.narrow(&[0; 7]).is_err());
    }

    /// The capability file must grant exactly the commands defined here, and
    /// build.rs must declare exactly the same list.
    #[test]
    fn capability_and_build_manifest_list_exactly_these_commands() {
        let cap: Value = serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let mut granted: Vec<String> = cap["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_str().unwrap().to_string())
            .collect();
        granted.sort();
        let mut want: Vec<String> = COMMANDS.iter().map(|c| format!("allow-{}", c.replace('_', "-"))).collect();
        want.sort();
        assert_eq!(granted, want);
        let build = include_str!("../build.rs");
        for c in COMMANDS {
            assert!(build.contains(&format!("\"{c}\"")), "build.rs missing {c}");
        }
    }
}
