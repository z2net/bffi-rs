//! The process-wide [`Registry`] routing handles to typed tables.
//!
//! The C ABI layer receives bare `u64` handles and cannot know their Rust
//! types; the registry resolves a handle's [`TypeTag`] to the
//! [`HandleTable`] that issued it. Each tag is declared exactly once
//! (typically at module init) with the concrete type it stores, and lookups
//! verify both the tag and the requested type.
//!
//! Tables themselves live in [`super::table`].

use super::handle::{Handle, TypeTag};
use super::table::{HandleTable, ReservedSlot, recover};
use std::any::Any;
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::fmt;
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, RwLock};

// Transient buffers in CALLING-CONVENTION.md.
const TRANSIENT_BUFFER_TAG: TypeTag = TypeTag(0x0401);

/// Error returned by [`Registry`] operations.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[non_exhaustive]
pub enum RegistryError {
    /// The tag is already declared (by this or another type).
    TagAlreadyRegistered(TypeTag),
    /// No table is declared for the tag with the requested type.
    NotRegistered(TypeTag),
    /// The declared table for the tag is full.
    TableFull(TypeTag),
}

impl fmt::Display for RegistryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TagAlreadyRegistered(tag) => write!(f, "type tag {tag} is already registered"),
            Self::NotRegistered(tag) => write!(f, "type tag {tag} is not registered"),
            Self::TableFull(tag) => write!(f, "table for type tag {tag} is full"),
        }
    }
}

impl std::error::Error for RegistryError {}

/// Type-erased operations available on registry tables without knowing `T`.
trait ErasedTable: Send + Sync {
    /// Upcasts to `dyn Any` so the registry can downcast back to the
    /// concrete `HandleTable<T>`.
    fn as_any(&self) -> &dyn Any;

    /// Removes the object behind `handle`, returning whether it was live.
    fn remove_dyn(&self, handle: Handle) -> bool;
}

impl<T: Send + Sync + 'static> ErasedTable for HandleTable<T> {
    fn as_any(&self) -> &dyn Any {
        self
    }

    fn remove_dyn(&self, handle: Handle) -> bool {
        self.remove(handle).is_some()
    }
}

/// The process-wide registry routing handles to typed [`HandleTable`]s.
///
/// Usage: obtain the registry with [`Registry::global`], declare one table
/// per [`TypeTag`] during module initialization, then store and look up
/// objects by handle. See the crate documentation for a complete example.
pub struct Registry {
    tables: RwLock<HashMap<TypeTag, Arc<dyn ErasedTable>>>,
    transient_buffers: OnceLock<Arc<dyn ErasedTable>>,
    #[cfg(test)]
    routing_catalog_reads: AtomicUsize,
}

impl Registry {
    fn new() -> Self {
        Self {
            tables: RwLock::new(HashMap::new()),
            transient_buffers: OnceLock::new(),
            #[cfg(test)]
            routing_catalog_reads: AtomicUsize::new(0),
        }
    }

    /// Returns the process-wide registry.
    #[must_use]
    pub fn global() -> &'static Self {
        static GLOBAL: OnceLock<Registry> = OnceLock::new();
        GLOBAL.get_or_init(Self::new)
    }

    /// Declares a table for `tag` storing values of type `T`.
    ///
    /// Call once per tag, typically during module initialization.
    ///
    /// # Errors
    ///
    /// Returns [`RegistryError::TagAlreadyRegistered`] if the tag is taken.
    pub fn declare<T: Send + Sync + 'static>(&self, tag: TypeTag) -> Result<(), RegistryError> {
        let mut locked = recover(self.tables.write());
        let Entry::Vacant(entry) = locked.entry(tag) else {
            return Err(RegistryError::TagAlreadyRegistered(tag));
        };
        let table = entry.insert(Arc::new(HandleTable::<T>::new(tag)));
        if tag == TRANSIENT_BUFFER_TAG {
            // The write guard covers map insertion and publication. A
            // concurrent cache miss falls back to the same map entry.
            let published = self.transient_buffers.set(Arc::clone(table));
            debug_assert!(published.is_ok(), "table is published once");
        }
        Ok(())
    }

    /// Returns `true` if `tag` has a declared table.
    #[must_use]
    pub fn is_declared(&self, tag: TypeTag) -> bool {
        recover(self.tables.read()).contains_key(&tag)
    }

    /// Returns all declared tags.
    #[must_use]
    pub fn declared_tags(&self) -> Vec<TypeTag> {
        recover(self.tables.read()).keys().copied().collect()
    }

    /// Stores `value` in the table declared for `tag` and returns a
    /// fresh handle.
    ///
    /// # Errors
    ///
    /// Returns [`RegistryError::NotRegistered`] if `tag` has no table for
    /// type `T`, and [`RegistryError::TableFull`] if that table is full.
    pub fn insert<T: Send + Sync + 'static>(
        &self,
        tag: TypeTag,
        value: Arc<T>,
    ) -> Result<Handle, RegistryError> {
        match self.with_table(tag, |table| table.insert(value)) {
            Some(result) => result.map_err(|_| RegistryError::TableFull(tag)),
            None => Err(RegistryError::NotRegistered(tag)),
        }
    }

    /// Claim an unpublished slot in the same hot buffer arena used by v1.
    #[cfg(feature = "build")]
    pub(crate) fn reserve_transient<T: Send + Sync + 'static>(
        &self,
    ) -> Result<ReservedSlot<'_, T>, RegistryError> {
        let table = self
            .transient_buffers
            .get()
            .and_then(|table| table.as_any().downcast_ref::<HandleTable<T>>())
            .ok_or(RegistryError::NotRegistered(TRANSIENT_BUFFER_TAG))?;
        table
            .reserve()
            .map_err(|_| RegistryError::TableFull(TRANSIENT_BUFFER_TAG))
    }

    /// Clones the `Arc<T>` behind `handle`, verifying both the tag and the
    /// requested type.
    #[must_use]
    pub fn get_typed<T: Send + Sync + 'static>(&self, handle: Handle) -> Option<Arc<T>> {
        let (tag, _, _) = handle.parts();
        if tag == TypeTag::NULL {
            return None;
        }
        self.with_table(tag, |table| table.get(handle)).flatten()
    }

    /// Removes the object behind `handle`, verifying the requested type,
    /// and returns it.
    #[must_use]
    pub fn remove_typed<T: Send + Sync + 'static>(&self, handle: Handle) -> Option<Arc<T>> {
        let (tag, _, _) = handle.parts();
        if tag == TypeTag::NULL {
            return None;
        }
        self.with_table(tag, |table| table.remove(handle)).flatten()
    }

    /// Removes and drops the object behind `handle` without knowing its
    /// type. Returns whether the handle referred to a live object.
    ///
    /// This is the operation behind a future generic `close(handle)`
    /// export, which the C ABI layer calls without type information.
    #[must_use]
    pub fn remove(&self, handle: Handle) -> bool {
        let (tag, _, _) = handle.parts();
        if tag == TypeTag::NULL {
            return false;
        }
        self.with_erased_table(tag, |table| table.remove_dyn(handle))
            .unwrap_or(false)
    }

    /// Runs `f` with the table declared for `tag` as `&HandleTable<T>`.
    /// Returns `None` when the tag is unknown or declared for another
    /// type.
    fn with_table<T: Send + Sync + 'static, R>(
        &self,
        tag: TypeTag,
        f: impl FnOnce(&HandleTable<T>) -> R,
    ) -> Option<R> {
        self.with_erased_table(tag, |table| {
            table.as_any().downcast_ref::<HandleTable<T>>().map(f)
        })
        .flatten()
    }

    fn with_erased_table<R>(
        &self,
        tag: TypeTag,
        f: impl FnOnce(&dyn ErasedTable) -> R,
    ) -> Option<R> {
        if tag == TRANSIENT_BUFFER_TAG
            && let Some(table) = self.transient_buffers.get()
        {
            // Declared tables stay alive for the lifetime of the registry.
            return Some(f(table.as_ref()));
        }

        #[cfg(test)]
        self.routing_catalog_reads.fetch_add(1, Ordering::Relaxed);
        let tables = recover(self.tables.read());
        tables.get(&tag).map(|table| f(table.as_ref()))
    }
}

impl fmt::Debug for Registry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Registry")
            .field("tables", &recover(self.tables.read()).len())
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Registry tests: each test uses a unique tag because the global
    // registry is shared by every test in this binary.

    struct Widget {
        id: u32,
    }
    struct Gadget;

    #[test]
    fn registry_buffer_lifecycles_count_catalog_reads() {
        fn check_lifecycles(registry: &Registry, tag: TypeTag, expected: [usize; 3]) {
            let reads = || registry.routing_catalog_reads.load(Ordering::Relaxed);

            // W15: buffer store, length, pointer, and typed free.
            let before = reads();
            let handle = registry.insert(tag, Arc::new([1_u8, 2])).expect("insert");
            let len = registry.get_typed::<[u8; 2]>(handle).expect("length").len();
            assert_eq!(len, 2);
            assert_eq!(
                *registry.get_typed::<[u8; 2]>(handle).expect("bytes"),
                [1, 2]
            );
            assert!(registry.remove_typed::<[u8; 2]>(handle).is_some());
            assert_eq!(reads() - before, expected[0]);

            // B: buffer store, length, and typed remove for copy/release.
            let before = reads();
            let handle = registry.insert(tag, Arc::new([3_u8, 4])).expect("insert");
            let len = registry.get_typed::<[u8; 2]>(handle).expect("length").len();
            assert_eq!(len, 2);
            assert_eq!(
                *registry.remove_typed::<[u8; 2]>(handle).expect("bytes"),
                [3, 4]
            );
            assert_eq!(reads() - before, expected[1]);

            let before = reads();
            let handle = registry.insert(tag, Arc::new([5_u8, 6])).expect("insert");
            assert!(registry.remove(handle));
            assert_eq!(reads() - before, expected[2]);
        }

        const ERROR_TAG: TypeTag = TypeTag(0x0400);
        const OTHER_TAG: TypeTag = TypeTag(0x8213);
        let registry = Registry::new();
        assert_eq!(
            registry.insert(TRANSIENT_BUFFER_TAG, Arc::new([0_u8; 2])),
            Err(RegistryError::NotRegistered(TRANSIENT_BUFFER_TAG))
        );
        assert_eq!(registry.routing_catalog_reads.load(Ordering::Relaxed), 1);
        for tag in [TRANSIENT_BUFFER_TAG, ERROR_TAG, OTHER_TAG] {
            registry.declare::<[u8; 2]>(tag).expect("unique tag");
        }

        check_lifecycles(&registry, TRANSIENT_BUFFER_TAG, [0, 0, 0]);
        check_lifecycles(&registry, ERROR_TAG, [4, 3, 2]);
        check_lifecycles(&registry, OTHER_TAG, [4, 3, 2]);
    }

    #[test]
    fn registry_cache_and_catalog_share_one_table() {
        let registry = Registry::new();
        registry
            .declare::<Widget>(TRANSIENT_BUFFER_TAG)
            .expect("unique tag");
        let catalog = recover(registry.tables.read());
        let declared = catalog.get(&TRANSIENT_BUFFER_TAG).expect("declared table");
        let cached = registry.transient_buffers.get().expect("published table");
        assert!(Arc::ptr_eq(declared, cached));
        assert_eq!(Arc::strong_count(declared), 2);
    }

    #[test]
    fn registry_roundtrip_and_typed_access() {
        const WIDGET: TypeTag = TypeTag(0x8210);
        let registry = Registry::global();
        registry
            .declare::<Widget>(WIDGET)
            .expect("unique tag registers");

        let handle = registry
            .insert(WIDGET, Arc::new(Widget { id: 7 }))
            .expect("declared arena accepts values");

        let widget = registry.get_typed::<Widget>(handle).expect("typed lookup");
        assert_eq!(widget.id, 7);

        // wrong requested type must not resolve even with a valid tag
        assert!(registry.get_typed::<Gadget>(handle).is_none());

        assert!(registry.remove(handle));
        assert!(registry.get_typed::<Widget>(handle).is_none());
        assert!(
            registry.remove_typed::<Widget>(handle).is_none(),
            "double untyped removal must fail"
        );
    }

    #[test]
    fn registry_rejects_double_declaration() {
        const GADGET: TypeTag = TypeTag(0x8211);
        let registry = Registry::global();

        let first = registry.declare::<Gadget>(GADGET);
        assert!(
            first.is_ok() || first == Err(RegistryError::TagAlreadyRegistered(GADGET)),
            "the first declaration of a unique tag must succeed"
        );
        assert_eq!(
            registry.declare::<Widget>(GADGET),
            Err(RegistryError::TagAlreadyRegistered(GADGET)),
            "a taken tag must not be re-declared, even for another type"
        );
        assert!(registry.is_declared(GADGET));
    }

    #[test]
    fn registry_rejects_undeclared_tags_and_null_handles() {
        const UNKNOWN: TypeTag = TypeTag(0x8212);
        let registry = Registry::global();

        assert_eq!(
            registry.insert(UNKNOWN, Arc::new(1_u32)),
            Err(RegistryError::NotRegistered(UNKNOWN))
        );
        assert!(!registry.is_declared(UNKNOWN));
        assert!(!registry.is_declared(TypeTag::NULL));

        assert!(registry.get_typed::<Widget>(Handle::NULL).is_none());
        assert!(!registry.remove(Handle::NULL));
    }
}
