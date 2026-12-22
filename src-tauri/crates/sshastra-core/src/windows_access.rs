//! Windows access rules, for files and pipes that only this user may open.

use std::fs::File;
use std::io;
use std::mem::{size_of, size_of_val};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsHandle, AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::{LocalFree, GENERIC_WRITE, HLOCAL, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// Memory a Windows conversion function allocated with `LocalAlloc`.
struct LocalAllocation(HLOCAL);

impl Drop for LocalAllocation {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

/// Access rules made from their text form (SDDL).
pub struct SecurityDescriptor(LocalAllocation);

impl SecurityDescriptor {
    pub fn from_sddl(sddl: &str) -> io::Result<Self> {
        let sddl: Vec<u16> = sddl.encode_utf16().chain([0]).collect();
        let mut descriptor = null_mut();
        // Convert copies the SDDL into its own allocation.
        check(unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut(),
            )
        })?;
        Ok(Self(LocalAllocation(descriptor)))
    }

    /// For a handle no child process inherits. Points into `self`, which must
    /// outlive every use of it.
    pub fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.0 .0,
            bInheritHandle: 0,
        }
    }
}

/// The SID of the user this process runs as, as text.
pub fn current_user_sid() -> io::Result<String> {
    // This pseudo-handle is valid in this process and is not closed.
    user_sid(unsafe { BorrowedHandle::borrow_raw(GetCurrentProcess()) })
}

/// The SID of the user `process` runs as, as text.
pub fn user_sid(process: BorrowedHandle<'_>) -> io::Result<String> {
    let mut token = null_mut();
    // OpenProcessToken returns an owned handle when successful.
    check(unsafe { OpenProcessToken(process.as_raw_handle(), TOKEN_QUERY, &mut token) })?;
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    let token = token.as_handle();
    let mut len = 0;
    unsafe { GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut len) };
    if len < size_of::<TOKEN_USER>() as u32 {
        return Err(io::Error::last_os_error());
    }
    // Allocate enough aligned storage for TOKEN_USER and its SID.
    let mut data = vec![0usize; (len as usize).div_ceil(size_of::<usize>())];
    check(unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            data.as_mut_ptr().cast(),
            size_of_val(data.as_slice()) as u32,
            &mut len,
        )
    })?;
    let mut string = null_mut();
    // The successful TokenUser query filled the aligned buffer and its SID.
    check(unsafe {
        let user = &*data.as_ptr().cast::<TOKEN_USER>();
        ConvertSidToStringSidW(user.User.Sid, &mut string)
    })?;
    let _allocation = LocalAllocation(string.cast());
    // ConvertSidToStringSidW returned an allocated, NUL-terminated string.
    let mut end = string;
    unsafe {
        while *end != 0 {
            end = end.add(1);
        }
        Ok(String::from_utf16_lossy(std::slice::from_raw_parts(
            string,
            end.offset_from(string) as usize,
        )))
    }
}

/// Opens a file that must not exist yet for writing. From its first byte only
/// this user, the system and administrators can open it, whatever its folder
/// allows; OpenSSH refuses a private key that others can read.
pub(crate) fn create_private_file(path: &Path) -> io::Result<File> {
    let sid = current_user_sid()?;
    let access =
        SecurityDescriptor::from_sddl(&format!("D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{sid})"))?;
    let attributes = access.attributes();
    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // The path, attributes and descriptor live through CreateFileW.
    let handle = unsafe {
        CreateFileW(
            path.as_ptr(),
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // CreateFileW returned an owned handle.
    Ok(File::from(unsafe { OwnedHandle::from_raw_handle(handle) }))
}

fn check(success: i32) -> io::Result<()> {
    if success == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
