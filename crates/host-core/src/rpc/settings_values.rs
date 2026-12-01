//! App settings value rules, independent of RPC dispatch and persistence.
use super::{rpc_err, JsonRpcError};
use crate::tools;
use serde_json::Value;

pub(super) const DEFAULT_LARGE_PASTE_THRESHOLD: i64 = 600;
const MIN_LARGE_PASTE_THRESHOLD: i64 = 1;
const MAX_LARGE_PASTE_THRESHOLD: i64 = 1_000_000;
/// Upper bound for a legacy prompt-enhancement template, in characters. The
/// setting remains validated while older profiles and config-sync backups can
/// still contain it for the optional plugin's one-time migration.
const MAX_PROMPT_ENHANCEMENT_TEMPLATE_CHARS: usize = 8000;
/// The placeholder a usable user template must carry.
const PROMPT_ENHANCEMENT_DRAFT_VARIABLE: &str = "{{draft}}";

/// A template override is either absent, blank (meaning "use the default"), or
/// a non-blank string within the length bound; a user template must also carry
/// the draft variable, or the draft never reaches the model.
fn prompt_enhancement_template_error(field: &str, value: &Value) -> Option<String> {
    let Some(text) = value.as_str() else {
        return Some(format!("{field} must be a string"));
    };
    if text.trim().is_empty() {
        return None;
    }
    if text.chars().count() > MAX_PROMPT_ENHANCEMENT_TEMPLATE_CHARS {
        return Some(format!(
            "{field} must not exceed {MAX_PROMPT_ENHANCEMENT_TEMPLATE_CHARS} characters"
        ));
    }
    if field == "promptEnhancementUserTemplate" && !text.contains(PROMPT_ENHANCEMENT_DRAFT_VARIABLE)
    {
        return Some(format!(
            "promptEnhancementUserTemplate must contain {PROMPT_ENHANCEMENT_DRAFT_VARIABLE}"
        ));
    }
    None
}

pub(crate) fn validate_context_compaction_mode(value: &Value) -> Result<(), &'static str> {
    if value
        .get("contextCompactionMode")
        .is_some_and(|mode| !matches!(mode.as_str(), Some("default") | Some("codex")))
    {
        return Err("contextCompactionMode must be default or codex");
    }
    Ok(())
}

pub(super) fn normalize_settings_value(mut value: Value) -> Value {
    if let Some(object) = value.as_object_mut() {
        let compaction_mode = match object.get("contextCompactionMode").and_then(Value::as_str) {
            Some("codex") => "codex",
            _ => "default",
        };
        object.insert(
            "contextCompactionMode".into(),
            Value::String(compaction_mode.into()),
        );
        object.remove("planApprovalPermissionMode");
        if object.get("defaultMode").and_then(Value::as_str) == Some("chat") {
            object.insert("defaultMode".into(), Value::String("plan".into()));
        }
        let valid_command_shell = object
            .get("defaultCommandShell")
            .and_then(Value::as_str)
            .is_some_and(tools::shell::is_known_shell_id);
        if !valid_command_shell {
            object.insert(
                "defaultCommandShell".into(),
                Value::String(tools::shell::default_shell_id().into()),
            );
        }
        let valid_large_paste_threshold = object
            .get("largePasteThreshold")
            .and_then(Value::as_i64)
            .is_some_and(|threshold| {
                (MIN_LARGE_PASTE_THRESHOLD..=MAX_LARGE_PASTE_THRESHOLD).contains(&threshold)
            });
        if !valid_large_paste_threshold {
            object.insert(
                "largePasteThreshold".into(),
                Value::Number(DEFAULT_LARGE_PASTE_THRESHOLD.into()),
            );
        }
        // The network policy replaced three per-feature switches. A section that
        // is present is written back in the shape
        // `packages/shared/src/network-policy.ts` defines: a usable `mode`, plus
        // the one-time notice flag when it is set. Anything unusable falls back
        // to the documented default, `relaxed`; the plaintext flag of a build
        // before the mode existed survives as `strict`, because its `false` was
        // the user's own answer.
        let stored_policy = object
            .get("networkPolicy")
            .filter(|value| !value.is_null())
            .cloned();
        if let Some(stored_policy) = stored_policy {
            let policy = stored_policy.as_object().cloned().unwrap_or_default();
            let mode = match policy.get("mode").and_then(Value::as_str) {
                Some("relaxed") => "relaxed",
                Some("strict") => "strict",
                _ => {
                    if policy.get("allowInsecureUserEndpoints") == Some(&Value::Bool(false)) {
                        "strict"
                    } else {
                        "relaxed"
                    }
                }
            };
            let mut next = serde_json::Map::new();
            next.insert("mode".into(), Value::String(mode.into()));
            if policy.get("insecureNoticeAcknowledged") == Some(&Value::Bool(true)) {
                next.insert("insecureNoticeAcknowledged".into(), Value::Bool(true));
            }
            object.insert("networkPolicy".into(), Value::Object(next));
        }
        // A blank override means "use the built-in default", and an unusable
        // one (wrong type, oversized, or a user template without the draft
        // variable) falls back to the default too, rather than leaving a
        // prompt that would silently drop the user's draft.
        // The system prompt is part of the feature contract, not a preference:
        // an override written by an older build is dropped so the store cannot
        // hold a value that would never be read.
        object.remove("promptEnhancementSystemPrompt");
        let template_field = "promptEnhancementUserTemplate";
        let unusable_template = match object.get(template_field) {
            None => false,
            Some(value) => match prompt_enhancement_template_error(template_field, value) {
                Some(_) => true,
                None => value.as_str().is_some_and(|text| text.trim().is_empty()),
            },
        };
        if unusable_template {
            object.remove(template_field);
        }
    }
    value
}

pub(super) fn merge_settings_value(stored: Option<Value>, incoming: Value) -> Value {
    let Value::Object(incoming) = incoming else {
        return incoming;
    };
    let mut merged = match stored {
        Some(Value::Object(object)) => object,
        _ => serde_json::Map::new(),
    };
    merged.extend(incoming);
    Value::Object(merged)
}

pub(super) fn validate_settings_value(value: &Value) -> Result<(), JsonRpcError> {
    let Some(object) = value.as_object() else {
        return Ok(());
    };
    validate_context_compaction_mode(value)
        .map_err(|message| rpc_err(1002, message, "INVALID_PARAMS"))?;
    if object
        .get("backgroundJobContinuationEnabled")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err(rpc_err(
            1002,
            "backgroundJobContinuationEnabled must be a boolean",
            "INVALID_PARAMS",
        ));
    }
    if object
        .get("scheduledTasksEnabled")
        .is_some_and(|enabled| !enabled.is_boolean())
    {
        return Err(rpc_err(
            1002,
            "scheduledTasksEnabled must be a boolean",
            "INVALID_PARAMS",
        ));
    }
    if let Some(policy) = object.get("networkPolicy").filter(|v| !v.is_null()) {
        let Some(policy) = policy.as_object() else {
            return Err(rpc_err(
                1002,
                "networkPolicy must be an object",
                "INVALID_PARAMS",
            ));
        };
        if policy
            .get("mode")
            .is_some_and(|mode| !matches!(mode.as_str(), Some("relaxed") | Some("strict")))
        {
            return Err(rpc_err(
                1002,
                "networkPolicy.mode must be relaxed or strict",
                "INVALID_PARAMS",
            ));
        }
        if policy
            .get("insecureNoticeAcknowledged")
            .is_some_and(|flag| !flag.is_boolean())
        {
            return Err(rpc_err(
                1002,
                "insecureNoticeAcknowledged must be a boolean",
                "INVALID_PARAMS",
            ));
        }
    }
    if let Some(binding) = object.get("imageGeneration").filter(|v| !v.is_null()) {
        for (key, max) in [("providerId", 128), ("modelId", 256)] {
            if !binding
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty() && s.len() <= max)
            {
                return Err(rpc_err(
                    1002,
                    "invalid image generation binding",
                    "INVALID_PARAMS",
                ));
            }
        }
    }
    if let Some(candidates) = object.get("imageGenerationModels").filter(|v| !v.is_null()) {
        let Some(candidates) = candidates.as_array() else {
            return Err(rpc_err(
                1002,
                "imageGenerationModels must be an array",
                "INVALID_PARAMS",
            ));
        };
        if candidates.len() > 128 {
            return Err(rpc_err(
                1002,
                "imageGenerationModels contains too many models",
                "INVALID_PARAMS",
            ));
        }
        for binding in candidates {
            for (key, max) in [("providerId", 128), ("modelId", 256)] {
                if !binding
                    .get(key)
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty() && s.len() <= max)
                {
                    return Err(rpc_err(
                        1002,
                        "invalid image generation candidate",
                        "INVALID_PARAMS",
                    ));
                }
            }
        }
    }
    if let Some(template_value) = object.get("promptEnhancementUserTemplate") {
        if let Some(message) =
            prompt_enhancement_template_error("promptEnhancementUserTemplate", template_value)
        {
            return Err(rpc_err(1002, message, "INVALID_PARAMS"));
        }
    }
    if let Some(preference) = object.get("updatePreference") {
        if !matches!(preference.as_str(), Some("automatic") | Some("manual")) {
            return Err(rpc_err(
                1002,
                "updatePreference must be automatic or manual",
                "INVALID_PARAMS",
            ));
        }
    }
    if let Some(version) = object.get("lastNotifiedUpdateVersion") {
        let Some(version) = version.as_str() else {
            return Err(rpc_err(
                1002,
                "lastNotifiedUpdateVersion must be a non-empty string",
                "INVALID_PARAMS",
            ));
        };
        if version.trim().is_empty() || version.len() > 128 {
            return Err(rpc_err(
                1002,
                "lastNotifiedUpdateVersion must contain 1 to 128 characters",
                "INVALID_PARAMS",
            ));
        }
    }
    if let Some(version) = object.get("updateDismissedVersion") {
        match version {
            serde_json::Value::Null => {}
            serde_json::Value::String(version) => {
                if version.trim().is_empty() || version.len() > 128 {
                    return Err(rpc_err(
                        1002,
                        "updateDismissedVersion must contain 1 to 128 characters",
                        "INVALID_PARAMS",
                    ));
                }
            }
            _ => {
                return Err(rpc_err(
                    1002,
                    "updateDismissedVersion must be a string or null",
                    "INVALID_PARAMS",
                ));
            }
        }
    }
    if let Some(infinite_retry) = object.get("infiniteProviderRetry") {
        if !infinite_retry.is_boolean() {
            return Err(rpc_err(
                1002,
                "infiniteProviderRetry must be a boolean",
                "INVALID_PARAMS",
            ));
        }
    }
    if let Some(keep_awake) = object.get("keepAwakeWhileRunning") {
        if !keep_awake.is_boolean() {
            return Err(rpc_err(
                1002,
                "keepAwakeWhileRunning must be a boolean",
                "INVALID_PARAMS",
            ));
        }
    }
    if object
        .get("foregroundCacheWarmingEnabled")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err(rpc_err(
            1002,
            "foregroundCacheWarmingEnabled must be a boolean",
            "INVALID_PARAMS",
        ));
    }
    if let Some(threshold_value) = object.get("largePasteThreshold") {
        let Some(threshold) = threshold_value.as_i64() else {
            return Err(rpc_err(
                1002,
                "largePasteThreshold must be an integer",
                "INVALID_PARAMS",
            ));
        };
        if !(MIN_LARGE_PASTE_THRESHOLD..=MAX_LARGE_PASTE_THRESHOLD).contains(&threshold) {
            return Err(rpc_err(
                1002,
                format!(
                    "largePasteThreshold must be between {MIN_LARGE_PASTE_THRESHOLD} and {MAX_LARGE_PASTE_THRESHOLD}"
                ),
                "INVALID_PARAMS",
            ));
        }
    }
    if let Err(message) = crate::network_proxy::validate_network_proxy(value) {
        return Err(rpc_err(1002, message, "INVALID_PARAMS"));
    }
    let Some(shell_value) = object.get("defaultCommandShell") else {
        return Ok(());
    };
    let Some(shell_id) = shell_value.as_str() else {
        return Err(rpc_err(
            1002,
            "defaultCommandShell must be a supported command shell ID",
            "COMMAND_SHELL_INVALID",
        ));
    };
    if !tools::shell::is_known_shell_id(shell_id) {
        return Err(rpc_err(
            1002,
            format!("unknown command shell ID '{shell_id}'"),
            "COMMAND_SHELL_INVALID",
        ));
    }
    let catalog = tools::shell::catalog(None);
    if !catalog
        .choices
        .iter()
        .any(|choice| choice.id == shell_id && choice.available)
    {
        return Err(rpc_err(
            1002,
            format!("command shell ID '{shell_id}' is unavailable on this platform"),
            "COMMAND_SHELL_INVALID",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::{rpc::handle_request, state::AppState};
    use serde_json::json;
    use std::sync::Arc;
    use tokio::sync::{mpsc, Mutex};

    fn test_state() -> (tempfile::TempDir, AppState) {
        let dir = tempfile::tempdir().unwrap();
        let mut state = AppState::open(dir.path()).unwrap();
        state.handshook = true;
        (dir, state)
    }

    #[tokio::test]
    async fn context_compaction_settings_roundtrip_preserves_legacy_and_unrelated_fields() {
        let (dir, state) = test_state();
        let mut state = Arc::new(Mutex::new(state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let initial = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        assert_eq!(initial["contextCompactionMode"], "default");
        for mode in ["codex", "default"] {
            handle_request(
                state.clone(),
                "settings.set",
                json!({
                    "contextCompactionMode": mode,
                    "contextCompaction": { "enabled": false },
                    "theme": "light"
                }),
                tx.clone(),
            )
            .await
            .unwrap();
            handle_request(
                state.clone(),
                "settings.set",
                json!({ "enterToSend": false }),
                tx.clone(),
            )
            .await
            .unwrap();
            drop(state);
            let mut restarted = AppState::open(dir.path()).unwrap();
            restarted.handshook = true;
            state = Arc::new(Mutex::new(restarted));
            let settings = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
                .await
                .unwrap();
            assert_eq!(settings["contextCompactionMode"], mode);
            assert_eq!(settings["contextCompaction"], json!({ "enabled": false }));
            assert_eq!(settings["theme"], "light");
            assert_eq!(settings["enterToSend"], false);
        }
        for invalid in [
            json!(null),
            json!("future"),
            json!(false),
            json!(1),
            json!({}),
            json!([]),
        ] {
            let error = handle_request(
                state.clone(),
                "settings.set",
                json!({
                    "contextCompactionMode": invalid, "theme": "dark"
                }),
                tx.clone(),
            )
            .await
            .unwrap_err();
            assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
        }
        let stored = state.lock().await.db.get_setting("app").unwrap().unwrap();
        assert_eq!(stored["contextCompactionMode"], "default");
        assert_eq!(stored["theme"], "light");
    }

    #[tokio::test]
    async fn context_compaction_settings_unknown_persisted_reads_use_default() {
        let (_dir, state) = test_state();
        state.db.set_setting("app", &json!({
            "contextCompactionMode": "future", "contextCompaction": { "enabled": false }, "theme": "dark"
        })).unwrap();
        let state = Arc::new(Mutex::new(state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let settings = handle_request(state, "settings.get", json!({}), tx)
            .await
            .unwrap();
        assert_eq!(settings["contextCompactionMode"], "default");
        assert_eq!(settings["contextCompaction"], json!({ "enabled": false }));
        assert_eq!(settings["theme"], "dark");
    }
}
