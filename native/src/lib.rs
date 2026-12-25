//! In-process DSH kernel. No child process, environment or global session state.
#![deny(unsafe_code)]

mod gpt;
mod proxy;
mod reply;
mod rpc;

use napi_derive::napi;

#[napi]
pub fn engine_id() -> &'static str {
    "dsh-gpt-core/1"
}
