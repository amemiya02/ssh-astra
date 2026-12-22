use std::io;
use std::os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle};
use std::time::Duration;

use sshastra_core::windows_access::{current_user_sid, user_sid, SecurityDescriptor};
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
use windows_sys::Win32::Foundation::ERROR_PIPE_BUSY;
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::SECURITY_IDENTIFICATION;
use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;
use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

use super::super::MAX_CLIENTS;

#[derive(Clone)]
pub struct Endpoint {
    name: String,
    sid: String,
}

impl Endpoint {
    pub fn current_user() -> io::Result<Self> {
        let sid = current_user_sid()?;
        Ok(Self {
            name: format!(r"\\.\pipe\sshastra-agent-{sid}"),
            sid,
        })
    }

    #[cfg(test)]
    pub fn isolated(directory: &std::path::Path) -> Self {
        let mut endpoint = Self::current_user().unwrap();
        endpoint.name.push('-');
        endpoint
            .name
            .push_str(&directory.file_name().unwrap().to_string_lossy());
        endpoint
    }

    pub async fn connect(&self) -> io::Result<NamedPipeClient> {
        loop {
            match ClientOptions::new()
                .security_qos_flags(SECURITY_IDENTIFICATION)
                .open(&self.name)
            {
                Ok(client) => {
                    verify_server(&client, &self.sid)?;
                    return Ok(client);
                }
                Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                Err(error) => return Err(error),
            }
        }
    }

    fn create(&self, first: bool) -> io::Result<NamedPipeServer> {
        let access = SecurityDescriptor::from_sddl(&format!("D:P(A;;GA;;;{})", self.sid))?;
        let mut attributes = access.attributes();
        // Both the attributes and descriptor live through CreateNamedPipeW.
        unsafe {
            ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .max_instances(MAX_CLIENTS + 1)
                .in_buffer_size(16 * 1024)
                .out_buffer_size(16 * 1024)
                .create_with_security_attributes_raw(
                    &self.name,
                    (&mut attributes as *mut SECURITY_ATTRIBUTES).cast(),
                )
        }
    }
}

pub struct Listener {
    endpoint: Endpoint,
    server: NamedPipeServer,
}

impl Listener {
    pub fn bind(endpoint: &Endpoint) -> io::Result<Self> {
        Ok(Self {
            endpoint: endpoint.clone(),
            server: endpoint.create(true)?,
        })
    }

    pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
        if let Err(error) = self.server.connect().await {
            let _ = self.server.disconnect();
            return Err(error);
        }
        // Keep a waiting instance open as the accepted one goes to a worker.
        let next = self.endpoint.create(false);
        if next.is_err() {
            let _ = self.server.disconnect();
        }
        Ok(std::mem::replace(&mut self.server, next?))
    }
}

fn verify_server(client: &NamedPipeClient, sid: &str) -> io::Result<()> {
    let mut pid = 0;
    // The pipe handle remains owned by the live client while querying it.
    check(unsafe { GetNamedPipeServerProcessId(client.as_raw_handle(), &mut pid) })?;
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return Err(io::Error::last_os_error());
    }
    // OpenProcess returned an owned handle.
    let process = unsafe { OwnedHandle::from_raw_handle(process) };
    if user_sid(process.as_handle())? != sid {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Agent access pipe belongs to another user",
        ));
    }
    Ok(())
}

fn check(success: i32) -> io::Result<()> {
    if success == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
