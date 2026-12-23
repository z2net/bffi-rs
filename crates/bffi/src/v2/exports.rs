//! Explicit exports. No symbols are emitted without an author aggregation.

#[doc(hidden)]
#[macro_export]
macro_rules! __bffi_v2_stub {
 ($name:ident($($arg:ident:$ty:ty),*) -> $result:ty, $stage:literal, $body:expr) => {
    #[doc = "# Safety\nSupply writable, disjoint out slots and keep any callback alive on its owner through delivery."]
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn $name($($arg:$ty,)*out:*mut $result,err:*mut u64)->u32{
        let op=||$body;
        // SAFETY: forwarded from the generated C boundary.
        unsafe{$crate::v2::call(out,err,$stage,op)}
    }
 };
 ($name:ident($($arg:ident:$ty:ty),*), $stage:literal, $body:expr) => {
    #[doc = "# Safety\nSupply a writable error slot and keep any callback alive on its owner through delivery."]
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn $name($($arg:$ty,)*err:*mut u64)->u32{
        let op=||$body;
        // SAFETY: forwarded from the generated C boundary.
        unsafe{$crate::v2::call(&mut (),err,$stage,op)}
    }
 };
}

/// Export the bounded-1 subset alongside the normal runtime buffer ABI.
/// Each list contains Rust functions in the current scope. See docs/RUNTIME-V2.md.
/// The supplied hash function must implement SHA-256.
#[macro_export]
macro_rules! bffi_runtime_v2 {
 (module=$module:literal, family=$family:literal,error=$e:ty,sha256=$hash:path,
 sync=[$($s:ident),*],task=[$($t:ident),*],stream=[$($p:ident),*] $(,)?)=>{
    /// Typed metadata shared by the static emitter and native probe.
    pub const BFFI_RUNTIME_V2:$crate::v2::Profile=$crate::v2::Profile{
        module:$module,family:$family,error:<$e>::BFFI_V2,sha256:$hash,
        calls:&[$((stringify!($s),$crate::v2::Mode::Sync),)*
                $((stringify!($t),$crate::v2::Mode::Task),)*
                $((stringify!($p),$crate::v2::Mode::Stream),)*],
    };
    /// # Safety
    /// Supply a writable buffer for the specified capacity.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn bffi_contract_probe_v2(out:*mut u8,capacity:u32)->u32{
        // SAFETY: forwarded from this C boundary.
        unsafe{$crate::v2::probe(&BFFI_RUNTIME_V2,out,capacity)}
    }
    $(
    const _:()={
        #[unsafe(export_name=concat!("bffi_owner1_call_",stringify!($s)))]
        unsafe extern "C" fn owned(owner:u64,id:u64,out:*mut u32,err:*mut u64)->u32{
            let op=||{
                let _credit=$crate::v2::owner::admit(owner,"sync.call")?;
                $crate::v2::sync::<$e>($s(id),BFFI_RUNTIME_V2.error)
            };
            // SAFETY: identical slot contract to the unscoped application export.
            unsafe{$crate::v2::call(out,err,"sync.call",op)}
        }
        #[unsafe(export_name=concat!("bffi_v2_",stringify!($s)))]
        unsafe extern "C" fn shim(id:u64,out:*mut u32,err:*mut u64)->u32{
            let op=||$crate::v2::sync::<$e>($s(id),BFFI_RUNTIME_V2.error);
            // SAFETY: ABI requires writable, disjoint output slots.
            unsafe{$crate::v2::call(out,err,"sync.call",op)}
        }
    };
    )*
    $(
    const _:()={
        #[unsafe(export_name=concat!("bffi_owner1_call_",stringify!($t)))]
        unsafe extern "C" fn owned(owner:u64,id:u64,out:*mut u64,err:*mut u64)->u32{
            let op=||{
                let _credit=$crate::v2::owner::admit(owner,"async.attach")?;
                $crate::v2::tracked_task::<$e,_>($t(id),BFFI_RUNTIME_V2.error,Some(_credit))
            };
            // SAFETY: identical slot contract to the unscoped application export.
            unsafe{$crate::v2::call(out,err,"async.attach",op)}
        }
        #[unsafe(export_name=concat!("bffi_v2_",stringify!($t)))]
        unsafe extern "C" fn shim(id:u64,out:*mut u64,err:*mut u64)->u32{
            let op=||$crate::v2::task::<$e,_>($t(id),BFFI_RUNTIME_V2.error);
            // SAFETY: ABI requires writable, disjoint output slots.
            unsafe{$crate::v2::call(out,err,"async.attach",op)}
        }
    };
    )*
    $(
    const _:()={
        #[unsafe(export_name=concat!("bffi_owner1_call_",stringify!($p)))]
        unsafe extern "C" fn owned(owner:u64,id:u64,out:*mut u64,err:*mut u64)->u32{
            let op=||{
                let _credit=$crate::v2::owner::admit(owner,"sync.call")?;
                $crate::v2::tracked_stream::<$e,_>($p(id),BFFI_RUNTIME_V2.error,Some(_credit))
            };
            // SAFETY: identical slot contract to the unscoped application export.
            unsafe{$crate::v2::call(out,err,"sync.call",op)}
        }
        #[unsafe(export_name=concat!("bffi_v2_",stringify!($p)))]
        unsafe extern "C" fn shim(id:u64,out:*mut u64,err:*mut u64)->u32{
            let op=||$crate::v2::stream::<$e,_>($p(id),BFFI_RUNTIME_V2.error);
            // SAFETY: ABI requires writable, disjoint output slots.
            unsafe{$crate::v2::call(out,err,"sync.call",op)}
        }
    };
    )*
    $crate::__bffi_owner_controls!();
    $crate::__bffi_delivery_controls!();
 };
}
#[doc(hidden)]
#[macro_export]
macro_rules! __bffi_delivery_controls { () => {
    $crate::__bffi_v2_stub!(bffi_v2_async_attach(h:u64,complete:u64),"async.attach",{
        // SAFETY: caller retains complete on its owner until delivery returns.
        unsafe{$crate::v2::control(h,"attach",complete)}
    });
    $crate::__bffi_v2_stub!(bffi_v2_async_cancel(h:u64),"async.attach",{
        // SAFETY: no callback argument.
        unsafe{$crate::v2::control(h,"cancel",0)}
    });
    $crate::__bffi_v2_stub!(bffi_v2_async_discard(h:u64),"async.attach",{
        // SAFETY: no callback argument.
        unsafe{$crate::v2::control(h,"discard",0)}
    });

    $crate::__bffi_v2_stub!(bffi_v2_stream_next(h:u64,max:u32)->u64,"stream.next",$crate::v2::next(h,max));
    $crate::__bffi_v2_stub!(bffi_v2_stream_drop(h:u64),"stream.next",$crate::v2::stream_control(h,true));
    $crate::__bffi_v2_stub!(bffi_v2_stream_set_wake(h:u64,wake:u64),"stream.next",{
        // SAFETY: the caller keeps wake live on this owner through revoke or delivery.
        unsafe{$crate::v2::set_wake(h,wake)}
    });
 };
}

#[doc(hidden)]
#[macro_export]
macro_rules! __bffi_owner_controls { () => {
    $crate::__bffi_v2_stub!(bffi_owner1_open(limit:u32)->u64,"async.attach",$crate::v2::owner::open(limit));
    $crate::__bffi_v2_stub!(bffi_owner1_snapshot(owner:u64,close:u32)->[u64;14],"async.attach",$crate::v2::owner::inspect(owner,close));
    $crate::__bffi_v2_stub!(bffi_owner1_pump(owner:u64)->u64,"async.attach",$crate::v2::owner::pump(owner));
    $crate::__bffi_v2_stub!(bffi_owner1_lost(owner:u64)->u64,"async.attach",$crate::v2::owner::lost(owner));
    $crate::__bffi_v2_stub!(bffi_v2_pump()->u64,"async.attach",Ok($crate::pump()));
}; }

/// Explicit typed sync, task and pull aggregation.
#[macro_export]
macro_rules! bffi_typed_v2 {
 (delivery=true,$($args:tt)*)=>{
    $crate::bffi_typed_v2!(@profile true,$($args)*);
    $crate::__bffi_delivery_controls!();
 };
 (@profile $enabled:literal,module=$module:literal, family=$family:literal,sha256=$hash:path,
 functions=[$($f:path),* $(,)?],types=[$($t:ty => $key:literal),* $(,)?] $(,classes=[$($c:ty),+ $(,)?])? $(,)?)=>{
    /// One immutable source for the emitter and probe.
    pub const BFFI_TYPED_V2:$crate::v2::SyncProfile=$crate::v2::SyncProfile{
        module:$module,family:$family,sha256:$hash,delivery:$enabled,
        classes:&[$($(<$c>::BFFI_CLASS_V2),+)?], calls:&[$($f),*],types:&[$(($key,<$t>::BFFI_V2)),*]
    };
    /// # Safety
    /// Supply a writable output buffer of at least capacity bytes.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn bffi_contract_probe_v2(out:*mut u8,capacity:u32)->u32{
        // SAFETY: delegated output contract.
        unsafe{BFFI_TYPED_V2.probe(out,capacity)}
    }
    $crate::__bffi_owner_controls!();
 };
 (module=$($args:tt)*)=>{
    $crate::bffi_typed_v2!(@profile false,module=$($args)*);
 };
}

/// Experimental registry-v1 companion. Opt in once alongside owner-v1.
#[macro_export]
macro_rules! bffi_registry_v1 {
    () => {
        $crate::__bffi_v2_stub!(bffi_owner1_activity_v1(owner:u64)->[u64;2],"async.attach",$crate::v2::owner::activity(owner));
        $crate::__bffi_v2_stub!(bffi_owner1_registry_v1(owner:u64)->[u64;5],"async.attach",$crate::v2::owner::registries(owner));
    };
}
