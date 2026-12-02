//! Access list of the key file on Windows: only the current user, SYSTEM and
//! Administrators, inheritance cut.

use std::ffi::c_void;
use std::fs::File;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{FromRawHandle, RawHandle};
use std::path::Path;
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::{
    CloseHandle, LocalFree, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    ConvertStringSidToSidW, GetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    AclSizeInformation, EqualSid, GetAce, GetAclInformation, GetSecurityDescriptorControl,
    GetTokenInformation, TokenUser, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION,
    DACL_SECURITY_INFORMATION, INHERITED_ACE, OWNER_SECURITY_INFORMATION, SECURITY_ATTRIBUTES,
    SE_DACL_PROTECTED, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_DELETE, FILE_SHARE_READ,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

const SYSTEM_SID: &str = "S-1-5-18";
const ADMINISTRATORS_SID: &str = "S-1-5-32-544";
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;

/// Memory allocated by the security API, released with `LocalFree`.
struct LocalMem(*mut c_void);

impl Drop for LocalMem {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn wide_path(path: &Path) -> Vec<u16> {
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn sid_to_string(sid: *mut c_void) -> io::Result<String> {
    let mut text: *mut u16 = null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let guard = LocalMem(text.cast());
    let mut len = 0;
    while unsafe { *text.add(len) } != 0 {
        len += 1;
    }
    let out = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, len) });
    drop(guard);
    Ok(out)
}

pub fn current_user_sid() -> io::Result<String> {
    struct Token(HANDLE);
    impl Drop for Token {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }
    let mut raw: HANDLE = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let token = Token(raw);
    let mut needed = 0u32;
    unsafe { GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut needed) };
    if needed == 0 {
        return Err(io::Error::last_os_error());
    }
    // u64 elements keep the buffer aligned for TOKEN_USER.
    let mut buf = vec![0u64; (needed as usize).div_ceil(8)];
    if unsafe {
        GetTokenInformation(token.0, TokenUser, buf.as_mut_ptr().cast(), needed, &mut needed)
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let user = unsafe { &*(buf.as_ptr() as *const TOKEN_USER) };
    sid_to_string(user.User.Sid)
}

/// Owner and access list of the key. The owner is named: without `O:` the
/// file would belong to the token's default owner, the Administrators group
/// under an elevated token, and the owner check would reject the key of every
/// elevated session.
pub fn sddl_for(user: &str) -> String {
    format!("O:{user}D:PAI(A;;FA;;;{user})(A;;FA;;;{SYSTEM_SID})(A;;FA;;;{ADMINISTRATORS_SID})")
}

fn protected_descriptor() -> io::Result<LocalMem> {
    let sddl = wide(&sddl_for(&current_user_sid()?));
    let mut descriptor: *mut c_void = null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(LocalMem(descriptor))
}

/// Creates `path`, which must not exist, with the protected access list from
/// its first instant: Windows checks access when a handle is opened, so a
/// file created with inherited rights stays readable to whoever opened it then.
pub fn create_private(path: &Path) -> io::Result<File> {
    let descriptor = protected_descriptor()?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: 0,
    };
    let handle = unsafe {
        CreateFileW(
            wide_path(path).as_ptr(),
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_DELETE,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_handle(handle as RawHandle) })
}

/// `audit_as` for the account this process runs as.
pub fn audit(path: &Path) -> io::Result<Result<(), String>> {
    audit_as(path, &current_user_sid()?)
}

/// `Ok(Ok(()))` when `user` owns the file and its access list is protected,
/// names `user` and holds only allowed entries of `user`, SYSTEM and
/// Administrators; `Ok(Err(why))` when the owner is someone else or the list is
/// open; `Err` when it cannot be read.
pub fn audit_as(path: &Path, user: &str) -> io::Result<Result<(), String>> {
    let mut dacl: *mut ACL = null_mut();
    let mut owner: *mut c_void = null_mut();
    let mut descriptor: *mut c_void = null_mut();
    let code = unsafe {
        GetNamedSecurityInfoW(
            wide_path(path).as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor,
        )
    };
    if code != 0 {
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    let _descriptor = LocalMem(descriptor);
    let mut user_sid: *mut c_void = null_mut();
    if unsafe { ConvertStringSidToSidW(wide(user).as_ptr(), &mut user_sid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let user_sid = LocalMem(user_sid);
    if owner.is_null() || unsafe { EqualSid(owner, user_sid.0) } == 0 {
        let who = if owner.is_null() { "nobody".to_string() } else { sid_to_string(owner)? };
        return Ok(Err(format!("is owned by {who}, not by the expected account")));
    }
    if dacl.is_null() {
        return Ok(Err("has no access list, so it is open to everyone".to_string()));
    }
    let mut control = 0u16;
    let mut revision = 0u32;
    if unsafe { GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if control & SE_DACL_PROTECTED == 0 {
        return Ok(Err("inherits access rights from its directory".to_string()));
    }

    let mut allowed = vec![user_sid];
    for text in [SYSTEM_SID, ADMINISTRATORS_SID] {
        let mut sid: *mut c_void = null_mut();
        if unsafe { ConvertStringSidToSidW(wide(text).as_ptr(), &mut sid) } == 0 {
            return Err(io::Error::last_os_error());
        }
        allowed.push(LocalMem(sid));
    }

    let mut info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe {
        GetAclInformation(
            dacl,
            (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
            std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let mut user_entry = false;
    for index in 0..info.AceCount {
        let mut ace: *mut c_void = null_mut();
        if unsafe { GetAce(dacl, index, &mut ace) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let header = unsafe { &*(ace as *const ACE_HEADER) };
        if header.AceType != ACCESS_ALLOWED_ACE_TYPE {
            return Ok(Err(format!("holds an access entry of type {}", header.AceType)));
        }
        if u32::from(header.AceFlags) & INHERITED_ACE != 0 {
            return Ok(Err("holds an inherited access entry".to_string()));
        }
        let sid = unsafe { std::ptr::addr_of!((*(ace as *const ACCESS_ALLOWED_ACE)).SidStart) }
            as *mut c_void;
        if !allowed
            .iter()
            .any(|known| unsafe { EqualSid(sid, known.0) } != 0)
        {
            return Ok(Err(format!("grants rights to {}", sid_to_string(sid)?)));
        }
        user_entry |= unsafe { EqualSid(sid, allowed[0].0) } != 0;
    }
    if !user_entry {
        return Ok(Err("has no access entry for the current user".to_string()));
    }
    Ok(Ok(()))
}
