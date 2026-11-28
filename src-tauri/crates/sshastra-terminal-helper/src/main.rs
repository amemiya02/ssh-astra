//! `sshastra-terminal`: the Durable Terminal helper SSH Astra uploads to a
//! Host (ADR 0004). Linux only; elsewhere this binary is a stub so the
//! workspace builds on every platform.

#[cfg(target_os = "linux")]
mod linux;

fn main() {
    #[cfg(target_os = "linux")]
    std::process::exit(linux::main());

    #[cfg(not(target_os = "linux"))]
    {
        eprintln!("sshastra-terminal runs only on Linux");
        std::process::exit(2);
    }
}
