//! The Durable Terminal helper (ADR 0004): one process per Durable Terminal
//! on the Host, holding its shell's PTY while the app is away.
//!
//! The protocol, the ring buffer, flow control and the per-connection session
//! logic are plain modules, built and tested on every platform. The process
//! itself (start, the `poll` loop, the PTY and the socket) is Linux only; on
//! other platforms the binary is a stub.

pub mod flow;
pub mod protocol;
pub mod ring;
pub mod session;
