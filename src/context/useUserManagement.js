import { useState, useEffect, useCallback, useRef } from 'react';
import { supabase } from '../supabase/client';
import dbStorage from '../utils/dbStorage';
import { hashPassword, getStoredUserSession } from '../utils/security';
import { isAllowedCompanyEmail } from '../utils/userMatcher';
import {
  INITIAL_USERS,
  ROLE_PRESETS,
  getDefaultRolePosition,
  LEGACY_MOCK_EMAILS,
  LEGACY_MOCK_IDS,
  sortUsersDeterministically,
  DEFAULT_GRANTED_ADMIN_MODULES,
  encodePermittedPagesForStorage
} from '../constants/roles';
import { isUUID, toValidUUID, isDcSite, resolveSite } from '../utils/appContextHelpers';

// Profile normalization helper (derives password status strictly from has_set_password boolean)
export const mapProfileToUser = (p) => {
  const isPasswordSet = Boolean(p.has_set_password);
  return {
    id: p.id,
    email: p.email,
    fullName: p.full_name,
    role: p.role,
    rolePosition: p.role_position,
    siteId: p.site_id,
    hasSetPassword: isPasswordSet,
    isActive: p.is_active ?? true
  };
};

export function useUserManagement({
  currentUser,
  getCurrentUser,
  setCurrentUser,
  sites,
  showToast,
  broadcastCloudEvent,
  enqueueOfflineAction,
  setCloudSyncStatus
}) {
  const getCurrentUserRef = useRef(getCurrentUser);
  const currentUserRef = useRef(currentUser);
  useEffect(() => {
    getCurrentUserRef.current = getCurrentUser;
    currentUserRef.current = currentUser;
  }, [getCurrentUser, currentUser]);

  const getActiveUser = useCallback(() => {
    if (currentUserRef.current) return currentUserRef.current;
    if (typeof getCurrentUserRef.current === 'function') {
      const u = getCurrentUserRef.current();
      if (u) return u;
    }
    return getStoredUserSession();
  }, []);

  const [usersList, setUsersList] = useState(() => {
    try {
      const deletedIds = JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || '[]').map(s => String(s).toLowerCase());
      let saved = null;
      try {
        saved = localStorage.getItem('mdc_users') || sessionStorage.getItem('mdc_users');
      } catch (e) {}

      let currentSavedUser = null;
      try {
        currentSavedUser = getStoredUserSession();
      } catch (e) {}

      let baseList = [];
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          baseList = parsed;
        }
      }
      if (baseList.length === 0) {
        baseList = INITIAL_USERS;
      }

      // Preserve current active session user so they are never lost on initial load
      if (currentSavedUser && currentSavedUser.email && !deletedIds.includes(currentSavedUser.email.toLowerCase()) && !deletedIds.includes(currentSavedUser.id?.toLowerCase())) {
        if (!baseList.some(u => (currentSavedUser.id && u.id?.toLowerCase() === currentSavedUser.id.toLowerCase()) || (u.email && u.email.toLowerCase() === currentSavedUser.email.toLowerCase()))) {
          baseList = [...baseList, currentSavedUser];
        }
      }

      return sortUsersDeterministically(
        baseList
          .filter(u =>
            !deletedIds.includes(u.id?.toLowerCase()) &&
            !deletedIds.includes(u.email?.toLowerCase()) &&
            !LEGACY_MOCK_EMAILS.includes(u.email?.toLowerCase()) &&
            !LEGACY_MOCK_IDS.includes(u.id)
          )
          .map(u => {
            if (u.role === 'parts_management') {
              return {
                ...u,
                permittedPages: ROLE_PRESETS.parts_management || ['request-parts', 'scan-in', 'multi-site', 'feedback']
              };
            }
            if (u.role === 'site_supervisor') {
              return {
                ...u,
                permittedPages: ROLE_PRESETS.site_supervisor || ['request-parts', 'scan-in', 'multi-site', 'user-access', 'feedback']
              };
            }
            return u;
          })
      );
    } catch (e) {
      console.warn('Error loading mdc_users:', e);
    }
    return INITIAL_USERS;
  });

  // Lightweight IndexedDB recovery on startup if local cache was empty (pure read, zero cloud queries)
  useEffect(() => {
    let isMounted = true;
    const activeUser = getActiveUser();
    const isAuthenticated = Boolean(activeUser?.id && activeUser?.role);
    if (isAuthenticated) {
      // Authenticated session active: hydrate user cache from local storage without network egress
    }
    dbStorage.getItem('mdc_users').then(cached => {
      if (isMounted && Array.isArray(cached) && cached.length > 0) {
        setUsersList(prev => (prev && prev.length > 0 ? prev : cached));
      }
    }).catch(() => {});
    return () => {
      isMounted = false;
    };
  }, [getActiveUser]);

  // Helper to bound any individual cloud call so user-management modals can never hang indefinitely
  const withOpTimeout = (promise, ms = 8000, label = 'Cloud operation') => {
    let timerId;
    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
      clearTimeout(timerId);
    });
  };

  // Helper to persist authoritative users registry to cloud
  const syncMasterUsersRegistry = async (usersListToSync, deletedIdsToSync = null, { skipFullDbSync = true } = {}) => {
    if (!supabase) return;
    try {
      const rawDeleted = deletedIdsToSync || JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || '[]');
      const activeEmails = new Set((usersListToSync || []).map(u => u.email?.toLowerCase()).filter(Boolean));
      const activeIds = new Set((usersListToSync || []).map(u => u.id?.toLowerCase()).filter(Boolean));
      const deleted = rawDeleted.filter(id => !activeEmails.has(id?.toLowerCase()) && !activeIds.has(id?.toLowerCase()));

      try {
        localStorage.setItem('mdc_deleted_user_ids', JSON.stringify(deleted));
      } catch (e) {}

      // Only run full-table reconciliation when explicitly requested (RPCs already update profiles/permissions atomically)
      if (!skipFullDbSync) {
        const activeUser = getActiveUser();
        if (activeUser?.role === 'superadmin' || activeUser?.role === 'admin') {
          await withOpTimeout(syncAllUsersToDatabase(usersListToSync, { skipRegistry: true }), 6000, 'Full user sync').catch(() => {});
        }
      }

      await withOpTimeout(
        supabase.from('saved_records').upsert({
          id: 'master_users_registry',
          record_type: 'users_registry',
          period_label: 'Master Users Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          notes: 'Master Provisioned Accounts & Permissions Registry',
          snapshot_data: {
            users: usersListToSync,
            deletedUserIds: deleted,
            updatedAt: new Date().toISOString()
          },
          updated_at: new Date().toISOString()
        }, { onConflict: 'id' }),
        6000,
        'Master users registry sync'
      );
    } catch (err) {
      console.warn('Sync master_users_registry notice:', err?.message || err);
    }
  };

  // Helper to sync all active provisioned users and their hashed passwords into Supabase PostgreSQL tables
  const syncAllUsersToDatabase = async (customList = null, { skipRegistry = false } = {}) => {
    if (!supabase) return;
    const listToSync = customList || usersList;
    if (!Array.isArray(listToSync) || listToSync.length === 0) return;

    try {
      const deletedIds = JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || '[]').map(s => String(s).toLowerCase());
      const activeUsers = listToSync.filter(u => 
        u.email && 
        !deletedIds.includes(u.email.toLowerCase()) && 
        !deletedIds.includes(u.id?.toLowerCase()) &&
        !LEGACY_MOCK_EMAILS.includes(u.email.toLowerCase())
      );

      const profileRows = activeUsers.map(u => {
        const cleanEmail = u.email.trim().toLowerCase();
        const validId = (u.id && isUUID(u.id)) ? u.id : toValidUUID(u.id || cleanEmail);
        const resolvedRole = u.role || 'user';
        const resolvedPosition = u.rolePosition || getDefaultRolePosition(resolvedRole);
        return {
          id: validId,
          email: cleanEmail,
          full_name: (u.fullName || cleanEmail.split('@')[0]).trim(),
          role: resolvedRole,
          role_position: resolvedPosition,
          site_id: (u.siteId && isUUID(u.siteId)) ? u.siteId : null,
          has_set_password: Boolean(u.hasSetPassword || u.passwordHash),
          is_active: u.isActive ?? true,
          is_deleted: false,
          updated_at: new Date().toISOString()
        };
      });

      const profileIdByEmail = new Map();
      for (let start = 0; start < profileRows.length; start += 100) {
        const profileBatch = profileRows.slice(start, start + 100);
        let { data: syncedProfiles, error: profileError } = await supabase
          .from('profiles')
          .upsert(profileBatch, { onConflict: 'email' })
          .select('id, email');
        if (profileError && /invalid input value for enum/i.test(String(profileError.message || ''))) {
          const fallbackBatch = profileBatch.map(row =>
            row.role === 'site_supervisor' ? { ...row, role: 'parts_management' } : row
          );
          const retry = await supabase
            .from('profiles')
            .upsert(fallbackBatch, { onConflict: 'email' })
            .select('id, email');
          syncedProfiles = retry.data;
          profileError = retry.error;
        }
        if (profileError) throw profileError;
        (syncedProfiles || []).forEach(profile => {
          if (profile.email && isUUID(profile.id)) profileIdByEmail.set(profile.email.toLowerCase(), profile.id);
        });
      }

      const permissionRows = activeUsers.flatMap(u => {
        const email = String(u.email || '').trim().toLowerCase();
        const userId = profileIdByEmail.get(email) || ((u.id && isUUID(u.id)) ? u.id : toValidUUID(u.id || email));
        const role = u.role || 'user';
        const perms = u.permittedPages || (role === 'superadmin' ? ROLE_PRESETS.superadmin : (ROLE_PRESETS[role] || ROLE_PRESETS.user));
        const encodedPerms = encodePermittedPagesForStorage(role, perms);
        return isUUID(userId) ? encodedPerms.map(pageId => ({ user_id: userId, page_id: pageId })) : [];
      });

      for (let start = 0; start < permissionRows.length; start += 250) {
        const permissionBatch = permissionRows.slice(start, start + 250);
        const { error: permissionError } = await supabase
          .from('user_page_permissions')
          .upsert(permissionBatch, { onConflict: 'user_id,page_id' });
        if (permissionError) throw permissionError;
      }

      if (!skipRegistry) await syncMasterUsersRegistry(activeUsers, deletedIds);
    } catch (e) {
      console.warn('syncAllUsersToDatabase notice:', e);
    }
  };

  // Helper: Check if two site IDs/codes refer to the exact same retail branch
  const isSameBranchSite = (siteA, siteB) => {
    if (!siteA || !siteB) return false;
    const rawA = String(siteA).trim().toLowerCase();
    const rawB = String(siteB).trim().toLowerCase();
    if (rawA === rawB) return true;
    const list = Array.isArray(sites) && sites.length > 0
      ? sites
      : (() => {
          try { return JSON.parse(localStorage.getItem('mdc_sites') || '[]'); } catch { return []; }
        })();
    const resolvedA = resolveSite(siteA, list);
    const resolvedB = resolveSite(siteB, list);
    if (resolvedA?.id && resolvedB?.id && String(resolvedA.id).toLowerCase() === String(resolvedB.id).toLowerCase()) return true;
    if (resolvedA?.code && resolvedB?.code && String(resolvedA.code).toUpperCase() === String(resolvedB.code).toUpperCase()) return true;
    return false;
  };

  // Helper: Strict authorization check for Site Supervisors (may ONLY manage parts_management accounts at their own branch)
  const canSiteSupervisorManageTarget = (caller, targetRole, targetSiteId) => {
    if (!caller || String(caller.role || '').toLowerCase() !== 'site_supervisor') return false;
    if (String(targetRole || '').toLowerCase() !== 'parts_management') return false;
    if (!caller.siteId || isDcSite(caller.siteId)) return false;
    if (!targetSiteId || isDcSite(targetSiteId)) return false;
    return isSameBranchSite(caller.siteId, targetSiteId);
  };

  // 1. Create / Provision New User
  const provisionUser = async ({ fullName, email, role, rolePosition, siteId, customPermissions }) => {
    const activeCaller = getActiveUser() || currentUser;
    const callerRoleLower = String(activeCaller?.role || '').toLowerCase();
    const isCallerAdmin = callerRoleLower === 'superadmin' || callerRoleLower === 'admin';
    const isCallerSiteSup = callerRoleLower === 'site_supervisor';

    if (activeCaller && !isCallerAdmin) {
      if (!isCallerSiteSup || !canSiteSupervisorManageTarget(activeCaller, role, siteId || activeCaller.siteId)) {
        const msg = isCallerSiteSup
          ? 'Unauthorized: Site Supervisors can only create PMG accounts assigned to their own branch.'
          : 'Unauthorized: Only administrators can provision users.';
        showToast(msg, 'error');
        return { success: false, error: msg };
      }
    }

    const cleanEmail = email.trim().toLowerCase();

    if (!isAllowedCompanyEmail(cleanEmail)) {
      showToast('User email must belong to the official company domain (@mobilecareph.com).', 'error');
      return { success: false, error: 'Only @mobilecareph.com email domain is accepted for internal security.' };
    }

    const activeExisting = usersList.find(u => u.email?.toLowerCase() === cleanEmail && u.isActive !== false);
    if (activeExisting) {
      showToast(`User with email ${cleanEmail} is already provisioned and active!`, 'error');
      return { success: false, error: 'User already exists' };
    }

    const effectiveRequestedSiteId = isCallerSiteSup ? activeCaller.siteId : siteId;
    const isBranchRole = role === 'parts_management' || role === 'site_supervisor';

    if (isBranchRole) {
      const isMissingSite = !effectiveRequestedSiteId || !String(effectiveRequestedSiteId).trim();
      if (isMissingSite || isDcSite(effectiveRequestedSiteId)) {
        const roleLabel = role === 'site_supervisor' ? 'Site Supervisor' : 'Parts Management (PMG)';
        const errorMsg = `A designated branch location is required for ${roleLabel} accounts. Central DC is restricted.`;
        showToast(errorMsg, 'error');
        return { success: false, error: errorMsg };
      }
    }

    const resolvedSiteId = isBranchRole
      ? effectiveRequestedSiteId
      : (effectiveRequestedSiteId || 'site-dc');

    const validUserId = toValidUUID(`usr-${Date.now()}-${cleanEmail}`);

    const newUser = {
      id: validUserId,
      email: cleanEmail,
      fullName: fullName.trim(),
      role,
      rolePosition: String(rolePosition || '').trim() || getDefaultRolePosition(role),
      siteId: resolvedSiteId,
      needsSiteAssignment: false,
      hasSetPassword: false,
      passwordHash: null,
      isActive: true,
      permittedPages: role === 'superadmin' ? ROLE_PRESETS.superadmin : (customPermissions || ROLE_PRESETS[role] || ROLE_PRESETS.user)
    };

    let filteredDeleted = [];
    try {
      const deletedIds = JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || sessionStorage.getItem('mdc_deleted_user_ids') || '[]');
      filteredDeleted = deletedIds.filter(id => id?.toLowerCase() !== cleanEmail && id?.toLowerCase() !== newUser.id.toLowerCase());
      localStorage.setItem('mdc_deleted_user_ids', JSON.stringify(filteredDeleted));
      sessionStorage.setItem('mdc_deleted_user_ids', JSON.stringify(filteredDeleted));
    } catch (e) {}

    const defaultPages = newUser.permittedPages;
    const finalRolePosition = newUser.rolePosition;

    let nextList = [...usersList.filter(u => u.email.toLowerCase() !== cleanEmail), newUser];
    setUsersList(nextList);
    try {
      localStorage.setItem('mdc_users', JSON.stringify(nextList));
      sessionStorage.setItem('mdc_users', JSON.stringify(nextList));
      dbStorage.setItem('mdc_users', nextList);
    } catch (e) {}

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        let effectiveSiteUUID = (resolvedSiteId && isUUID(resolvedSiteId)) ? resolvedSiteId : null;
        if (!effectiveSiteUUID && resolvedSiteId) {
          const resolved = resolveSite(resolvedSiteId, Array.isArray(sites) ? sites : undefined);
          if (resolved?.id && isUUID(resolved.id)) {
            effectiveSiteUUID = resolved.id;
          }
        }
        if (!effectiveSiteUUID && resolvedSiteId) {
          effectiveSiteUUID = toValidUUID(resolvedSiteId);
        }

        let effectiveUserId = validUserId;
        let provisionSuccess = false;
        let lastProvisionError = null;

        // 1. Run atomic admin_provision_user RPC first (updates profiles, permissions, and master_users_registry in 1 round-trip)
        try {
          const { data: rpcData, error: rpcErr } = await withOpTimeout(
            supabase.rpc('admin_provision_user', {
              p_email: cleanEmail,
              p_full_name: fullName.trim(),
              p_role: role,
              p_role_position: finalRolePosition,
              p_site_id: effectiveSiteUUID,
              p_permitted_pages: (defaultPages && defaultPages.length > 0) ? defaultPages : [],
              p_admin_email: getActiveUser()?.email || currentUser?.email || null,
              p_session_token: getActiveUser()?.sessionToken || currentUser?.sessionToken || null
            }),
            8000,
            'admin_provision_user RPC'
          );

          if (!rpcErr && rpcData?.success) {
            provisionSuccess = true;
            if (rpcData.user_id && isUUID(rpcData.user_id)) {
              effectiveUserId = rpcData.user_id;
            }
          } else if (rpcErr || rpcData?.error) {
            lastProvisionError = rpcErr?.message || rpcData?.error;
            console.warn('admin_provision_user RPC notice:', lastProvisionError);
          }
        } catch (rpcEx) {
          lastProvisionError = rpcEx?.message || String(rpcEx);
          console.warn('admin_provision_user RPC fallback notice:', rpcEx?.message || rpcEx);
        }

        // 2. Direct profiles upsert fallback ONLY if RPC was unavailable
        if (!provisionSuccess) {
          let { data: inserted, error: profErr } = await withOpTimeout(
            supabase
              .from('profiles')
              .upsert({
                id: validUserId,
                email: cleanEmail,
                full_name: fullName.trim(),
                role: role,
                role_position: finalRolePosition,
                site_id: effectiveSiteUUID,
                has_set_password: false,
                password_hash: null,
                is_active: true,
                is_deleted: false,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
              }, { onConflict: 'email' })
              .select('id, email, full_name, role, role_position, site_id, has_set_password, is_active, is_deleted'),
            6000,
            'profiles upsert fallback'
          );

          // Graceful ENUM fallback if PostgreSQL user_role enum has not yet added 'site_supervisor'
          if (profErr && role === 'site_supervisor' && /invalid input value for enum/i.test(profErr.message || '')) {
            const fallbackRes = await withOpTimeout(
              supabase
                .from('profiles')
                .upsert({
                  id: validUserId,
                  email: cleanEmail,
                  full_name: fullName.trim(),
                  role: 'parts_management',
                  role_position: finalRolePosition || 'Site Supervisor',
                  site_id: effectiveSiteUUID,
                  has_set_password: false,
                  password_hash: null,
                  is_active: true,
                  is_deleted: false,
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString()
                }, { onConflict: 'email' })
                .select('id, email, full_name, role, role_position, site_id, has_set_password, is_active, is_deleted'),
              6000,
              'profiles enum fallback'
            );
            inserted = fallbackRes.data;
            profErr = fallbackRes.error;
          }

          if (profErr) {
            lastProvisionError = lastProvisionError || profErr.message;
            console.warn('Profile upsert warning:', profErr.message);
          } else {
            provisionSuccess = true;
            if (inserted?.[0]?.id && isUUID(inserted[0].id)) {
              effectiveUserId = inserted[0].id;
            }
          }
        }

        if (!provisionSuccess) {
          showToast(
            `Account saved on this device only — could not save to shared database (${lastProvisionError || 'connection issue'}). Click Sync Data after checking connection.`,
            'error'
          );
          if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
          return { success: false, error: lastProvisionError || 'Database save failed', user: newUser };
        }

        const resolvedUserId = (effectiveUserId && isUUID(effectiveUserId)) ? effectiveUserId : validUserId;
        if (resolvedUserId !== validUserId) {
          newUser.id = resolvedUserId;
          nextList = nextList.map(u => u.email.toLowerCase() === cleanEmail ? { ...u, id: resolvedUserId } : u);
          setUsersList(nextList);
          try {
            localStorage.setItem('mdc_users', JSON.stringify(nextList));
            sessionStorage.setItem('mdc_users', JSON.stringify(nextList));
            dbStorage.setItem('mdc_users', nextList);
          } catch (e) {}
        }

        // Non-blocking background sync for registry mirror & auth bridge so modal closes immediately
        syncMasterUsersRegistry(nextList, filteredDeleted).catch(() => {});
        Promise.resolve(
          supabase.rpc('register_or_update_auth_user', {
            p_email: cleanEmail,
            p_password: null,
            p_full_name: fullName.trim(),
            p_role: role,
            p_site_id: effectiveSiteUUID,
            p_role_position: finalRolePosition,
            p_is_active: true
          })
        ).catch(() => {});

        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { email: cleanEmail, userId: effectiveUserId, table: 'saved_records' });
      } catch (dbErr) {
        console.error('Could not sync provisioned user:', dbErr?.message || dbErr);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (enqueueOfflineAction) {
          enqueueOfflineAction('PROFILE_UPSERT', {
            id: validUserId,
            email: cleanEmail,
            full_name: fullName.trim(),
            role,
            role_position: finalRolePosition,
            has_set_password: false,
            is_active: true,
            updated_at: new Date().toISOString()
          });
        }
        if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { email: cleanEmail, userId: validUserId, table: 'saved_records' });
        showToast(
          `Account saved on this device only — shared database error: ${dbErr?.message || dbErr}`,
          'error'
        );
        return { success: false, error: dbErr?.message || String(dbErr), user: newUser };
      }
    } else {
      if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { email: cleanEmail, userId: validUserId, table: 'saved_records' });
    }

    showToast(`Provisioned user ${fullName} (${cleanEmail}) as ${finalRolePosition}.`, 'success');
    return { success: true, user: newUser };
  };

  // 2. Update User Page Permission
  const toggleUserPagePermission = async (userId, pageId) => {
    const targetUser = usersList.find(u => u.id === userId);
    if (!targetUser) return;

    if (targetUser.role === 'superadmin' && pageId === 'user-access') {
      showToast('Superadmin cannot revoke access to User Access Management', 'warning');
      return;
    }

    const hasPage = targetUser.permittedPages?.includes(pageId);
    const newPerms = hasPage
      ? targetUser.permittedPages.filter(p => p !== pageId)
      : [...(targetUser.permittedPages || []), pageId];
    const nextRevokedDefaultModules = targetUser.role === 'admin' && DEFAULT_GRANTED_ADMIN_MODULES.includes(pageId)
      ? (hasPage
          ? Array.from(new Set([...(targetUser.revokedDefaultModules || []), pageId]))
          : (targetUser.revokedDefaultModules || []).filter(m => m !== pageId))
      : (targetUser.revokedDefaultModules || []);

    const nextUsersList = usersList.map(user => {
      if (user.id === userId) {
        return {
          ...user,
          revokedDefaultModules: nextRevokedDefaultModules,
          permittedPages: newPerms
        };
      }
      return user;
    });

    setUsersList(nextUsersList);
    try {
      localStorage.setItem('mdc_users', JSON.stringify(nextUsersList));
      sessionStorage.setItem('mdc_users', JSON.stringify(nextUsersList));
      dbStorage.setItem('mdc_users', nextUsersList);
    } catch (e) {}

    await syncMasterUsersRegistry(nextUsersList);

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        const profQuery = isUUID(userId)
          ? supabase.from('profiles').select('id').or(`id.eq.${userId},email.ilike.${targetUser.email}`).maybeSingle()
          : supabase.from('profiles').select('id').ilike('email', targetUser.email).maybeSingle();
        const { data: prof, error: findErr } = await profQuery;

        if (findErr) throw findErr;

        const effectiveProfId = (prof?.id && isUUID(prof.id)) ? prof.id : (isUUID(userId) ? userId : null);
        if (effectiveProfId) {
          if (hasPage) {
            const { error: delErr } = await supabase
              .from('user_page_permissions')
              .delete()
              .eq('user_id', effectiveProfId)
              .eq('page_id', pageId);
            if (delErr) throw delErr;
            if (targetUser.role === 'admin' && DEFAULT_GRANTED_ADMIN_MODULES.includes(pageId)) {
              const { error: revErr } = await supabase
                .from('user_page_permissions')
                .upsert({ user_id: effectiveProfId, page_id: `!${pageId}` }, { onConflict: 'user_id,page_id' });
              if (revErr) throw revErr;
            }
          } else {
            const { error: upErr } = await supabase
              .from('user_page_permissions')
              .upsert({ user_id: effectiveProfId, page_id: pageId }, { onConflict: 'user_id,page_id' });
            if (upErr) throw upErr;
            if (targetUser.role === 'admin' && DEFAULT_GRANTED_ADMIN_MODULES.includes(pageId)) {
              const { error: clrErr } = await supabase
                .from('user_page_permissions')
                .delete()
                .eq('user_id', effectiveProfId)
                .eq('page_id', `!${pageId}`);
              if (clrErr) throw clrErr;
            }
          }
        }
        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId: prof?.id || userId, pageId, hasPage: !hasPage, table: 'saved_records' });
      } catch (e) {
        console.error('Supabase permission sync error:', e.message);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, pageId, hasPage: !hasPage, table: 'saved_records' });
      }
    } else {
      if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, pageId, hasPage: !hasPage, table: 'saved_records' });
    }
  };

  // 3. Apply Role Preset to User
  const applyRolePresetToUser = async (userId, presetRole) => {
    const targetUser = usersList.find(u => u.id === userId);
    if (!targetUser) return;

    const pages = ROLE_PRESETS[presetRole] || [];
    const nextUsersList = usersList.map(user => {
      if (user.id === userId) {
        return {
          ...user,
          role: presetRole,
          revokedDefaultModules: presetRole === 'admin'
            ? DEFAULT_GRANTED_ADMIN_MODULES.filter(m => !pages.includes(m))
            : [],
          permittedPages: pages
        };
      }
      return user;
    });

    setUsersList(nextUsersList);
    try {
      localStorage.setItem('mdc_users', JSON.stringify(nextUsersList));
      sessionStorage.setItem('mdc_users', JSON.stringify(nextUsersList));
      dbStorage.setItem('mdc_users', nextUsersList);
    } catch (e) {}

    await syncMasterUsersRegistry(nextUsersList);

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        const profQuery = isUUID(userId)
          ? supabase.from('profiles').select('id').or(`id.eq.${userId},email.ilike.${targetUser.email}`).maybeSingle()
          : supabase.from('profiles').select('id').ilike('email', targetUser.email).maybeSingle();
        const { data: prof, error: profFindErr } = await profQuery;

        if (profFindErr) throw profFindErr;

        const effectiveProfId = (prof?.id && isUUID(prof.id)) ? prof.id : (isUUID(userId) ? userId : null);
        if (effectiveProfId) {
          const { error: upProfErr } = await supabase
            .from('profiles')
            .update({ role: presetRole, updated_at: new Date().toISOString() })
            .eq('id', effectiveProfId);
          if (upProfErr) throw upProfErr;

          await supabase
            .from('user_page_permissions')
            .delete()
            .eq('user_id', effectiveProfId);

          const encodedPresetPages = encodePermittedPagesForStorage(presetRole, pages);
          const rows = encodedPresetPages.map(pg => ({ user_id: effectiveProfId, page_id: pg }));
          if (rows.length > 0) {
            const { error: permErr } = await supabase.from('user_page_permissions').upsert(rows, { onConflict: 'user_id,page_id' });
            if (permErr) throw permErr;
          }
        }
        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId: prof?.id || userId, role: presetRole, table: 'saved_records' });
      } catch (e) {
        console.error('Supabase role preset sync error:', e.message);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, role: presetRole, table: 'saved_records' });
      }
    } else {
      if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, role: presetRole, table: 'saved_records' });
    }

    showToast(`Applied ${presetRole} default permissions`, 'success');
  };

  // 4. Toggle User Active Status
  const toggleUserActiveStatus = async (userId) => {
    const activeCaller = getActiveUser() || currentUser;
    const callerRoleLower = String(activeCaller?.role || '').toLowerCase();
    const isCallerAdmin = callerRoleLower === 'superadmin' || callerRoleLower === 'admin';
    const isCallerSiteSup = callerRoleLower === 'site_supervisor';
    const target = usersList.find(u => u.id === userId);

    if (activeCaller && !isCallerAdmin) {
      if (!isCallerSiteSup || !target || !canSiteSupervisorManageTarget(activeCaller, target.role, target.siteId)) {
        const msg = isCallerSiteSup
          ? 'Unauthorized: Site Supervisors can only activate or deactivate PMG accounts at their own branch.'
          : 'Unauthorized: Only administrators can modify user status.';
        showToast(msg, 'error');
        return;
      }
    }

    if (target?.id === currentUser?.id) {
      showToast('You cannot deactivate your own logged-in account', 'warning');
      return;
    }

    const nextState = !target.isActive;
    const nextUsersList = usersList.map(user => {
      if (user.id === userId) {
        return { ...user, isActive: nextState };
      }
      return user;
    });

    setUsersList(nextUsersList);
    try {
      localStorage.setItem('mdc_users', JSON.stringify(nextUsersList));
      sessionStorage.setItem('mdc_users', JSON.stringify(nextUsersList));
      dbStorage.setItem('mdc_users', nextUsersList);
    } catch (e) {}

    await syncMasterUsersRegistry(nextUsersList);

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        const statusUpdateQuery = isUUID(userId)
          ? supabase.from('profiles').update({ is_active: nextState, updated_at: new Date().toISOString() }).or(`id.eq.${userId},email.ilike.${target.email}`)
          : supabase.from('profiles').update({ is_active: nextState, updated_at: new Date().toISOString() }).ilike('email', target.email);
        const { error } = await statusUpdateQuery;
        if (error) throw error;

        try {
          await supabase.rpc('register_or_update_auth_user', {
            p_email: target.email,
            p_is_active: nextState
          });
        } catch (rpcErr) {
          console.debug('Status RPC sync note:', rpcErr?.message);
        }

        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) {
          if (!nextState) broadcastCloudEvent('FORCE_LOGOUT_USER', { userId, email: target.email, reason: 'Account deactivated by administrator' });
          broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, isActive: nextState, table: 'saved_records' });
        }
      } catch (e) {
        console.error('Supabase status sync error:', e.message);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (broadcastCloudEvent) {
          if (!nextState) broadcastCloudEvent('FORCE_LOGOUT_USER', { userId, email: target.email, reason: 'Account deactivated by administrator' });
          broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, isActive: nextState, table: 'saved_records' });
        }
      }
    } else {
      if (broadcastCloudEvent) {
        if (!nextState) broadcastCloudEvent('FORCE_LOGOUT_USER', { userId, email: target.email, reason: 'Account deactivated by administrator' });
        broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, isActive: nextState, table: 'saved_records' });
      }
    }

    showToast(`Account for ${target.fullName} is now ${nextState ? 'Active' : 'Deactivated'}`, 'info');
  };

  // 5. Update User Profile
  const updateUser = async (userId, { fullName, email, role, rolePosition, siteId, permittedPages: customPages }) => {
    const target = usersList.find(u => u.id === userId);
    if (!target) {
      return { success: false, error: 'User not found' };
    }

    const activeCallerForUpdate = getActiveUser() || currentUser;
    const callerUpdateRole = String(activeCallerForUpdate?.role || '').toLowerCase();
    const isCallerUpdateAdmin = callerUpdateRole === 'superadmin' || callerUpdateRole === 'admin';
    const isCallerUpdateSiteSup = callerUpdateRole === 'site_supervisor';

    if (activeCallerForUpdate && !isCallerUpdateAdmin) {
      const requestedRole = role || target.role;
      const requestedSite = siteId || target.siteId;
      if (
        !isCallerUpdateSiteSup ||
        !canSiteSupervisorManageTarget(activeCallerForUpdate, target.role, target.siteId) ||
        !canSiteSupervisorManageTarget(activeCallerForUpdate, requestedRole, requestedSite)
      ) {
        const msg = 'Unauthorized: Site Supervisors can only edit PMG accounts assigned to their own branch.';
        showToast(msg, 'error');
        return { success: false, error: msg };
      }
    }

    const activeCaller = getActiveUser() || currentUser;
    const isCallerAdmin = activeCaller?.role?.toLowerCase() === 'superadmin' || activeCaller?.role?.toLowerCase() === 'admin';
    const isCallerSup = activeCaller?.role?.toLowerCase() === 'site_supervisor';
    const isSelf = activeCaller?.id === userId || activeCaller?.email?.toLowerCase() === target.email?.toLowerCase();

    // Security guard: Only admins (or Site Supervisors for own-branch PMG) can edit others; regular users cannot elevate their own role
    if (activeCaller && !isCallerAdmin && !isCallerSup) {
      if (!isSelf) {
        showToast('Unauthorized: Only administrators can edit other user accounts.', 'error');
        return { success: false, error: 'Unauthorized: Admin privileges required.' };
      }
      if (role && role !== target.role) {
        showToast('Unauthorized: You cannot modify your own assigned role.', 'error');
        return { success: false, error: 'Unauthorized role escalation attempt.' };
      }
    }

    const cleanEmail = email.trim().toLowerCase();
    if (!isAllowedCompanyEmail(cleanEmail)) {
      showToast('User email must belong to the official company domain (@mobilecareph.com).', 'error');
      return { success: false, error: 'Only @mobilecareph.com email domain is accepted for internal security.' };
    }

    if (usersList.some(u => u.id !== userId && u.email.toLowerCase() === cleanEmail)) {
      showToast(`User with email ${cleanEmail} already exists!`, 'error');
      return { success: false, error: 'Email already in use' };
    }

    const previousEmail = target.email;
    const roleChanged = role !== target.role;
    const resolvedRole = role || target.role;
    const resolvedPosition = String(rolePosition || '').trim() || target.rolePosition || getDefaultRolePosition(resolvedRole);

    let finalPermittedPages = customPages;
    if (!finalPermittedPages) {
      finalPermittedPages = roleChanged
        ? (ROLE_PRESETS[resolvedRole] || target.permittedPages)
        : target.permittedPages;
    }

    const isTargetBranchRole = resolvedRole === 'parts_management' || resolvedRole === 'site_supervisor';
    if (isTargetBranchRole) {
      const targetSiteId = siteId || target.siteId;
      const isMissingSite = !targetSiteId || !String(targetSiteId).trim();
      if (isMissingSite || isDcSite(targetSiteId)) {
        const roleLabel = resolvedRole === 'site_supervisor' ? 'Site Supervisor' : 'Parts Management (PMG)';
        const errorMsg = `A designated branch location is required for ${roleLabel} accounts. Central DC is restricted.`;
        showToast(errorMsg, 'error');
        return { success: false, error: errorMsg };
      }
    }

    const nextSiteIdValue = isTargetBranchRole ? (siteId || target.siteId) : (siteId || target.siteId || 'site-dc');
    const didSiteChange = Boolean(
      target.siteId &&
      nextSiteIdValue &&
      !isSameBranchSite(target.siteId, nextSiteIdValue)
    );

    const updatedUser = {
      ...target,
      fullName: fullName.trim(),
      email: cleanEmail,
      role: resolvedRole,
      rolePosition: resolvedPosition,
      siteId: nextSiteIdValue,
      siteCode: didSiteChange ? undefined : target.siteCode,
      siteName: didSiteChange ? undefined : target.siteName,
      needsSiteAssignment: false,
      revokedDefaultModules: resolvedRole === 'admin'
        ? DEFAULT_GRANTED_ADMIN_MODULES.filter(m => !(finalPermittedPages || []).includes(m))
        : [],
      permittedPages: resolvedRole === 'superadmin' ? ROLE_PRESETS.superadmin : finalPermittedPages
    };

    const nextList = usersList.map(u => (u.id === userId ? updatedUser : u));
    setUsersList(nextList);
    try {
      localStorage.setItem('mdc_users', JSON.stringify(nextList));
      sessionStorage.setItem('mdc_users', JSON.stringify(nextList));
      dbStorage.setItem('mdc_users', nextList);
    } catch (e) {}

    if (currentUser?.id === userId || currentUser?.email?.toLowerCase() === previousEmail.toLowerCase()) {
      if (setCurrentUser) setCurrentUser(updatedUser);
    }

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        let updatedInDb = false;
        let updatedViaRpc = false;
        let lastDbError = null;
        const targetSiteId = (resolvedRole === 'parts_management' || resolvedRole === 'site_supervisor')
          ? (siteId || target.siteId)
          : (siteId || target.siteId || 'site-dc');
        let effectiveSiteId = null;

        const currentSitesList = Array.isArray(sites) && sites.length > 0
          ? sites
          : (() => {
              try { return JSON.parse(localStorage.getItem('mdc_sites') || '[]'); } catch { return []; }
            })();

        if (targetSiteId) {
          if (isUUID(targetSiteId)) {
            effectiveSiteId = targetSiteId;
          } else {
            const resolved = resolveSite(targetSiteId, currentSitesList);
            if (resolved?.id && isUUID(resolved.id)) {
              effectiveSiteId = resolved.id;
            } else if (isDcSite(targetSiteId, currentSitesList)) {
              const dcSite = currentSitesList.find(s => s.is_dc || (s.code && s.code.toUpperCase().includes('DC')));
              if (dcSite?.id && isUUID(dcSite.id)) {
                effectiveSiteId = dcSite.id;
              }
            }
          }
        }

        const updatePayload = {
          email: cleanEmail,
          full_name: fullName.trim(),
          role: resolvedRole,
          role_position: resolvedPosition,
          site_id: effectiveSiteId,
          is_active: target.isActive ?? true,
          updated_at: new Date().toISOString()
        };

        let effectiveProfId = isUUID(userId) ? userId : null;
        const activeCaller = getActiveUser();
        const callerEmail = activeCaller?.email || currentUser?.email || 'zhon.manaois@mobilecareph.com';

        // Try the current RPC signature first, then retry without the newer alias
        // so role edits continue to work while deployed migrations are catching up.
        try {
          const rpcArgs = {
            p_user_id: isUUID(userId) ? userId : null,
            p_email: cleanEmail,
            p_full_name: fullName.trim(),
            p_role: resolvedRole,
            p_role_position: resolvedPosition,
            p_site_id: effectiveSiteId,
            p_is_active: target.isActive ?? true,
            p_permitted_pages: finalPermittedPages || [],
            p_admin_email: callerEmail,
            p_caller_email: callerEmail,
            p_session_token: activeCaller?.sessionToken || currentUser?.sessionToken || null
          };
          let { data: rpcData, error: rpcErr } = await withOpTimeout(
            supabase.rpc('admin_update_user', rpcArgs),
            8000,
            'admin_update_user RPC'
          );

          if (rpcErr) {
            const legacyArgs = { ...rpcArgs };
            delete legacyArgs.p_caller_email;
            delete legacyArgs.p_session_token;
            const legacyResult = await withOpTimeout(
              supabase.rpc('admin_update_user', legacyArgs),
              8000,
              'admin_update_user legacy RPC'
            );
            rpcData = legacyResult.data;
            rpcErr = legacyResult.error;
          }

          if (!rpcErr && rpcData?.success) {
            updatedInDb = true;
            updatedViaRpc = true;
            if (rpcData.id && isUUID(rpcData.id)) effectiveProfId = rpcData.id;
          } else if (rpcErr || rpcData?.error) {
            lastDbError = rpcErr || new Error(rpcData?.error);
            console.warn('admin_update_user RPC notice:', rpcErr?.message || rpcData?.error);
          }
        } catch (rpcEx) {
          lastDbError = rpcEx;
          console.debug('admin_update_user RPC exception:', rpcEx);
        }

        if (!updatedInDb && isUUID(userId)) {
          const { data: byIdData, error: byIdErr } = await supabase
            .from('profiles')
            .update(updatePayload)
            .eq('id', userId)
            .select('id');

          if (!byIdErr && byIdData && byIdData.length > 0) {
            updatedInDb = true;
            effectiveProfId = byIdData[0].id;
          } else if (byIdErr) {
            lastDbError = byIdErr;
          }
        }

        if (!updatedInDb) {
          const { data: byEmailData, error: byEmailErr } = await supabase
            .from('profiles')
            .update(updatePayload)
            .ilike('email', previousEmail)
            .select('id');

          if (!byEmailErr && byEmailData && byEmailData.length > 0) {
            updatedInDb = true;
            effectiveProfId = byEmailData[0].id;
          } else if (byEmailErr) {
            lastDbError = byEmailErr;
          }
        }

        if (!updatedInDb) {
          const validProfId = isUUID(userId) ? userId : toValidUUID(`usr-${cleanEmail}`);
          const { data: upsertData, error: upsertErr } = await supabase
            .from('profiles')
            .upsert({
              id: validProfId,
              email: cleanEmail,
              full_name: fullName.trim(),
              role: resolvedRole,
              role_position: resolvedPosition,
              site_id: effectiveSiteId,
              has_set_password: target.hasSetPassword ?? true,
              is_active: target.isActive ?? true,
              is_deleted: false,
              updated_at: new Date().toISOString()
            }, { onConflict: 'email' })
            .select('id');
          if (upsertErr) {
            lastDbError = upsertErr;
            console.warn('Supabase profile upsert note:', upsertErr.message);
          } else if (upsertData && upsertData.length > 0) {
            updatedInDb = true;
            effectiveProfId = upsertData[0].id;
          }
        }

        // Update permissions directly ONLY when fallback path was used (RPC already updates user_page_permissions atomically)
        if (!updatedViaRpc && updatedInDb && finalPermittedPages && isUUID(effectiveProfId)) {
          await withOpTimeout(supabase.from('user_page_permissions').delete().eq('user_id', effectiveProfId), 5000, 'delete permissions');
          const encodedPages = encodePermittedPagesForStorage(resolvedRole, finalPermittedPages);
          const permRows = encodedPages.map(pageId => ({
            user_id: effectiveProfId,
            page_id: pageId
          }));
          if (permRows.length > 0) {
            await withOpTimeout(supabase.from('user_page_permissions').upsert(permRows, { onConflict: 'user_id,page_id' }), 5000, 'upsert permissions');
          }
        }

        // Ensure master_users_registry is updated immediately when site assignment changes so stale site data never reverts
        if (didSiteChange) {
          await syncMasterUsersRegistry(nextList).catch(() => {});
        } else {
          syncMasterUsersRegistry(nextList).catch(() => {});
        }

        if (updatedInDb) {
          if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        } else if (lastDbError) {
          throw new Error(`Profile was not saved to the database: ${lastDbError.message || lastDbError}`);
        }

        if (broadcastCloudEvent) {
          broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId: effectiveProfId, email: cleanEmail, siteId: effectiveSiteId, table: 'saved_records' });
          if (isTargetBranchRole && didSiteChange) {
            broadcastCloudEvent('FORCE_LOGOUT_USER', {
              userId: effectiveProfId,
              email: cleanEmail,
              siteChanged: true,
              reason: 'Assigned branch site was changed by an administrator. Please sign in again to load your new branch.'
            });
          }
        }
      } catch (dbErr) {
        console.error('Supabase profile update error:', dbErr.message);
        showToast(`Changes saved on this device only — shared database update failed (${dbErr.message}).`, 'error');
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, email: cleanEmail, table: 'saved_records' });
      }
    } else {
      if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, email: cleanEmail, table: 'saved_records' });
    }

    showToast(`Updated profile for ${fullName} (${resolvedPosition})`, 'success');
    return { success: true, user: updatedUser };
  };

  // 6. Update Role Position
  const updateUserRolePosition = async (userId, newRolePosition) => {
    const target = usersList.find(u => u.id === userId);
    if (!target) return { success: false, error: 'User not found' };

    const pos = String(newRolePosition || '').trim() || getDefaultRolePosition(target.role);
    const updatedUser = { ...target, rolePosition: pos };

    const nextList = usersList.map(u => u.id === userId ? updatedUser : u);
    setUsersList(nextList);
    if (currentUser?.id === userId && setCurrentUser) {
      setCurrentUser(updatedUser);
    }

    try {
      localStorage.setItem('mdc_users', JSON.stringify(nextList));
      sessionStorage.setItem('mdc_users', JSON.stringify(nextList));
      dbStorage.setItem('mdc_users', nextList);
    } catch (e) {}

    await syncMasterUsersRegistry(nextList);

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
      if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, rolePosition: pos, table: 'saved_records' });
    } else {
      if (broadcastCloudEvent) broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, rolePosition: pos, table: 'saved_records' });
    }

    showToast(`Updated role position for ${target.fullName} to "${pos}"`, 'success');
    return { success: true, user: updatedUser };
  };

  // 7. Reset User Password
  const resetUserPassword = async (userId, { newPassword, requireNextLoginReset = false }) => {
    const activeCaller = getActiveUser() || currentUser;
    const target = usersList.find(u => u.id === userId);
    if (!target) return { success: false, error: 'User not found' };

    const isSelfReset = activeCaller?.id === userId;
    const isSuperadminCaller = activeCaller?.role === 'superadmin';
    const isAuthorizedSupervisor = canSiteSupervisorManageTarget(activeCaller, target.role, target.siteId);
    if (activeCaller && !isSuperadminCaller && !isSelfReset && !isAuthorizedSupervisor) {
      showToast('Unauthorized: Only Superadmins or the branch Site Supervisor can reset passwords for this user.', 'error');
      return { success: false, error: 'Unauthorized' };
    }
    const finalPassword = String(newPassword || '').trim();
    const hasSet = Boolean(finalPassword && !requireNextLoginReset);
    const secureHash = finalPassword ? await hashPassword(finalPassword) : null;

    const updatedUser = {
      ...target,
      passwordHash: secureHash,
      hasSetPassword: hasSet
    };

    const nextList = usersList.map(u => (u.id === userId ? updatedUser : u));
    setUsersList(nextList);

    if (currentUser?.id === userId || currentUser?.email?.toLowerCase() === target.email?.toLowerCase()) {
      if (setCurrentUser) setCurrentUser(updatedUser);
    }

    try {
      localStorage.setItem('mdc_users', JSON.stringify(nextList));
      sessionStorage.setItem('mdc_users', JSON.stringify(nextList));
      dbStorage.setItem('mdc_users', nextList);
    } catch (e) {}

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        if (currentUser?.id === userId) {
          try { await supabase.auth.updateUser({ password: finalPassword }); } catch (authErr) {}
        }

        let resetViaRpc = false;
        try {
          const { data: rpcData, error: rpcErr } = await withOpTimeout(
            supabase.rpc('admin_reset_user_password', {
              p_email: target.email,
              p_new_password: finalPassword || null,
              p_require_setup: requireNextLoginReset,
              p_admin_email: getActiveUser()?.email || currentUser?.email || null,
              p_session_token: getActiveUser()?.sessionToken || currentUser?.sessionToken || null
            }),
            8000,
            'admin_reset_user_password RPC'
          );
          if (!rpcErr && rpcData?.success) {
            resetViaRpc = true;
            if (rpcData.session_token && (currentUser?.id === userId || currentUser?.email?.toLowerCase() === target.email?.toLowerCase())) {
              const refreshedSelf = { ...updatedUser, passwordHash: null, sessionToken: rpcData.session_token };
              if (setCurrentUser) setCurrentUser(refreshedSelf);
            }
          } else if (rpcErr || rpcData?.error) {
            console.warn('admin_reset_user_password notice:', rpcErr?.message || rpcData?.error);
          }
        } catch (e) {}

        syncMasterUsersRegistry(nextList).catch(() => {});

        if (!resetViaRpc) {
          const passUpdateQuery = isUUID(userId)
            ? supabase
                .from('profiles')
                .update({
                  has_set_password: hasSet,
                  password_hash: secureHash,
                  updated_at: new Date().toISOString()
                })
                .or(`id.eq.${userId},email.ilike.${target.email}`)
            : supabase
                .from('profiles')
                .update({
                  has_set_password: hasSet,
                  password_hash: secureHash,
                  updated_at: new Date().toISOString()
                })
                .ilike('email', target.email);

          const { error } = await passUpdateQuery;
          if (error) throw error;
        }

        if (finalPassword) {
          try {
            await supabase.rpc('register_or_update_auth_user', {
              p_email: target.email,
              p_password: finalPassword,
              p_full_name: target.fullName,
              p_role: target.role,
              p_site_id: (target.siteId && isUUID(target.siteId)) ? target.siteId : null,
              p_role_position: target.rolePosition || null,
              p_is_active: target.isActive !== false
            });
          } catch (rpcErr) {
            console.debug('Password reset RPC sync note:', rpcErr?.message);
          }
        }

        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) {
          if (requireNextLoginReset) broadcastCloudEvent('FORCE_LOGOUT_USER', { userId, email: target.email, reason: 'Password reset: Please set a new password' });
          broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, table: 'saved_records' });
        }
      } catch (dbErr) {
        console.error('Supabase password reset sync error:', dbErr.message);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (broadcastCloudEvent) {
          if (requireNextLoginReset) broadcastCloudEvent('FORCE_LOGOUT_USER', { userId, email: target.email, reason: 'Password reset: Please set a new password' });
          broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, table: 'saved_records' });
        }
      }
    } else {
      if (broadcastCloudEvent) {
        if (requireNextLoginReset) broadcastCloudEvent('FORCE_LOGOUT_USER', { userId, email: target.email, reason: 'Password reset: Please set a new password' });
        broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId, table: 'saved_records' });
      }
    }

    if (requireNextLoginReset) {
      showToast(`Password reset for ${target.fullName}. User will configure a new password on their next login.`, 'info');
    } else {
      showToast(`Password successfully updated for ${target.fullName}!`, 'success');
    }

    return { success: true, user: updatedUser };
  };

  // 8. Delete User
  const deleteUser = async (userId) => {
    const activeCaller = getActiveUser() || currentUser;
    const callerRoleLower = String(activeCaller?.role || '').toLowerCase();
    const isCallerAdmin = callerRoleLower === 'superadmin' || callerRoleLower === 'admin';
    const isCallerSiteSup = callerRoleLower === 'site_supervisor';

    const cleanUserId = String(userId || '').trim();
    const target = usersList.find(u => u.id === cleanUserId || u.email?.toLowerCase() === cleanUserId.toLowerCase());
    if (!target) {
      return { success: false, error: 'User not found' };
    }

    if (activeCaller && !isCallerAdmin) {
      if (!isCallerSiteSup || !canSiteSupervisorManageTarget(activeCaller, target.role, target.siteId)) {
        const msg = isCallerSiteSup
          ? 'Unauthorized: Site Supervisors can only delete PMG accounts assigned to their own branch.'
          : 'Unauthorized: Only administrators can delete users.';
        showToast(msg, 'error');
        return { success: false, error: msg };
      }
    }

    if (target.id === currentUser?.id || target.email?.toLowerCase() === currentUser?.email?.toLowerCase()) {
      showToast('You cannot delete your own account while logged in', 'warning');
      return { success: false, error: 'Cannot delete self' };
    }

    if (target.role === 'superadmin') {
      const remainingSuperadmins = usersList.filter(u => 
        u.role === 'superadmin' && 
        u.id !== target.id && 
        u.email?.toLowerCase() !== target.email?.toLowerCase()
      ).length;
      if (remainingSuperadmins < 1) {
        showToast('Cannot delete the last superadmin account', 'error');
        return { success: false, error: 'Last superadmin' };
      }
    }

    const cleanEmail = target.email?.toLowerCase();
    const targetId = String(target.id || cleanUserId);

    let deletedIds;
    try {
      deletedIds = JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || '[]').map(s => String(s).toLowerCase());
    } catch (e) {
      deletedIds = [];
    }

    if (targetId && !deletedIds.includes(targetId.toLowerCase())) {
      deletedIds.push(targetId.toLowerCase());
    }
    if (cleanEmail && !deletedIds.includes(cleanEmail)) {
      deletedIds.push(cleanEmail);
    }
    if (cleanUserId && !deletedIds.includes(cleanUserId.toLowerCase())) {
      deletedIds.push(cleanUserId.toLowerCase());
    }

    try {
      localStorage.setItem('mdc_deleted_user_ids', JSON.stringify(deletedIds));
      sessionStorage.setItem('mdc_deleted_user_ids', JSON.stringify(deletedIds));
    } catch (e) {
      console.warn('Error saving deleted user id:', e);
    }

    const nextList = usersList.filter(u => 
      u.id?.toLowerCase() !== targetId.toLowerCase() && 
      u.id?.toLowerCase() !== cleanUserId.toLowerCase() &&
      u.email?.toLowerCase() !== cleanEmail
    );
    setUsersList(nextList);

    try {
      localStorage.setItem('mdc_users', JSON.stringify(nextList));
      sessionStorage.setItem('mdc_users', JSON.stringify(nextList));
      dbStorage.setItem('mdc_users', nextList);
    } catch (e) {}

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        let deletedViaRpc = false;
        try {
          const { data: rpcData, error: rpcErr } = await withOpTimeout(
            supabase.rpc('admin_delete_user', {
              p_email: cleanEmail,
              p_user_id: isUUID(targetId) ? targetId : null,
              p_admin_email: getActiveUser()?.email || currentUser?.email || null,
              p_session_token: getActiveUser()?.sessionToken || currentUser?.sessionToken || null
            }),
            8000,
            'admin_delete_user RPC'
          );
          if (!rpcErr && rpcData?.success) {
            deletedViaRpc = true;
          } else if (rpcErr || rpcData?.error) {
            console.warn('admin_delete_user notice:', rpcErr?.message || rpcData?.error);
          }
        } catch (rpcEx) {
          console.warn('admin_delete_user RPC notice:', rpcEx?.message || rpcEx);
        }

        if (!deletedViaRpc) {
          try {
            if (isUUID(targetId)) {
              await withOpTimeout(supabase.from('user_page_permissions').delete().eq('user_id', targetId), 5000, 'delete permissions');
              await withOpTimeout(supabase.from('profiles').delete().eq('id', targetId), 5000, 'delete profile by id');
            }
            if (cleanEmail) {
              await withOpTimeout(supabase.from('profiles').delete().ilike('email', cleanEmail), 5000, 'delete profile by email');
            }
          } catch (directDelErr) {
            console.warn('Direct profile deletion fallback notice:', directDelErr?.message || directDelErr);
          }
        }

        // Non-blocking background sync for registry mirror so Delete modal closes immediately
        syncMasterUsersRegistry(nextList, deletedIds).catch(() => {});

        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) {
          broadcastCloudEvent('FORCE_LOGOUT_USER', { userId: targetId, email: cleanEmail, reason: 'Account deleted by administrator' });
          broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId: targetId, email: cleanEmail, action: 'DELETE', table: 'saved_records' });
        }
      } catch (e) {
        console.error('Delete user sync error:', e?.message || e);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (enqueueOfflineAction) enqueueOfflineAction('PROFILE_DELETE', { id: targetId, email: cleanEmail });
        if (broadcastCloudEvent) {
          broadcastCloudEvent('FORCE_LOGOUT_USER', { userId: targetId, email: cleanEmail, reason: 'Account deleted by administrator' });
          broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId: targetId, email: cleanEmail, action: 'DELETE', table: 'saved_records' });
        }
      }
    } else {
      if (broadcastCloudEvent) {
        broadcastCloudEvent('FORCE_LOGOUT_USER', { userId: targetId, email: cleanEmail, reason: 'Account deleted by administrator' });
        broadcastCloudEvent('USER_REGISTRY_UPDATED', { userId: targetId, email: cleanEmail, action: 'DELETE', table: 'saved_records' });
      }
    }

    showToast(`Deleted user ${target.fullName}`, 'success');
    return { success: true };
  };

  // Self-healing: push accounts that only exist on this device (pending first-time setup) to the shared database
  // through the trusted provisioning function, so a failed/slow save never leaves a user who "cannot sign in".
  const reconcileMissingProfiles = async ({ silent = false } = {}) => {
    if (!supabase) return { success: false, created: 0 };
    const caller = getActiveUser() || currentUser;
    const callerRole = String(caller?.role || '').toLowerCase();
    if (callerRole !== 'superadmin' && callerRole !== 'admin') return { success: false, created: 0 };

    try {
      let rows = null;
      let error = null;
      const rpcList = await withOpTimeout(
        supabase.rpc('get_all_active_users', {
          p_caller_email: caller?.email || null,
          p_session_token: caller?.sessionToken || null
        }),
        15000,
        'get_all_active_users'
      ).catch(() => ({ data: null, error: null }));

      if (Array.isArray(rpcList?.data) && rpcList.data.length > 0) {
        rows = rpcList.data;
      } else {
        const directRes = await withOpTimeout(
          supabase.from('profiles').select('email'),
          15000,
          'profiles list'
        );
        rows = directRes.data;
        error = directRes.error;
      }

      if (error || !Array.isArray(rows)) {
        if (!silent) showToast(`Could not check the shared database: ${error?.message || 'no response'}`, 'error');
        return { success: false, created: 0, error: error?.message };
      }

      const existing = new Set(rows.map(r => String(r.email || '').toLowerCase()));

      // The account list the admin is looking at is authoritative: if an account is visible here it must exist in the
      // shared database, even if an old delete marker for the same email is still lingering (e.g. delete → re-add).
      const missing = (usersList || []).filter(u => {
        const email = String(u.email || '').toLowerCase();
        return email
          && !existing.has(email)
          && !LEGACY_MOCK_EMAILS.includes(email)
          && u.isActive !== false
          && !(u.hasSetPassword && u.passwordHash);
      }).slice(0, 10);

      if (missing.length === 0) {
        if (!silent) showToast('All accounts are already saved in the shared database.', 'info');
        return { success: true, created: 0 };
      }

      let created = 0;
      let lastError = null;
      const createdEmails = [];
      for (const u of missing) {
        let siteUuid = (u.siteId && isUUID(u.siteId)) ? u.siteId : null;
        if (!siteUuid && u.siteId) {
          const resolved = resolveSite(u.siteId, Array.isArray(sites) ? sites : undefined);
          if (resolved?.id && isUUID(resolved.id)) siteUuid = resolved.id;
        }
        const pages = (u.permittedPages && u.permittedPages.length > 0) ? u.permittedPages : (ROLE_PRESETS[u.role] || []);
        try {
          const { data, error: rpcErr } = await withOpTimeout(
            supabase.rpc('admin_provision_user', {
              p_email: String(u.email).toLowerCase(),
              p_full_name: (u.fullName || String(u.email).split('@')[0]).trim(),
              p_role: u.role || 'user',
              p_role_position: u.rolePosition || getDefaultRolePosition(u.role || 'user'),
              p_site_id: siteUuid,
              p_permitted_pages: pages,
              p_admin_email: caller?.email || null,
              p_session_token: caller?.sessionToken || null
            }),
            20000,
            'admin_provision_user (reconcile)'
          );
          if (!rpcErr && data?.success) {
            created += 1;
            createdEmails.push(String(u.email).toLowerCase());
          } else {
            lastError = rpcErr?.message || data?.error || 'The database did not confirm the save';
          }
        } catch (e) {
          lastError = e?.message || String(e);
        }
      }

      // Clear lingering delete markers for accounts that now exist, so login and sync stop treating them as deleted
      if (createdEmails.length > 0) {
        try {
          const clean = (JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || '[]'))
            .filter(id => !createdEmails.includes(String(id).toLowerCase()));
          localStorage.setItem('mdc_deleted_user_ids', JSON.stringify(clean));
          sessionStorage.setItem('mdc_deleted_user_ids', JSON.stringify(clean));
          syncMasterUsersRegistry(usersList, clean).catch(() => {});
        } catch (e) {}
      }

      if (!silent) {
        if (created > 0 && !lastError) showToast(`Synced ${created} pending account${created === 1 ? '' : 's'} to the shared database. They can now sign in.`, 'success');
        else if (created > 0) showToast(`Synced ${created} account(s), but one failed: ${lastError}`, 'error');
        else showToast(`Could not sync pending accounts: ${lastError}`, 'error');
      }
      return { success: !lastError, created, error: lastError };
    } catch (e) {
      console.warn('reconcileMissingProfiles notice:', e?.message || e);
      if (!silent) showToast(`Could not sync pending accounts: ${e?.message || e}`, 'error');
      return { success: false, created: 0, error: e?.message };
    }
  };

  return {
    usersList,
    setUsersList,
    provisionUser,
    updateUser,
    updateUserRolePosition,
    resetUserPassword,
    deleteUser,
    toggleUserPagePermission,
    applyRolePresetToUser,
    toggleUserActiveStatus,
    reconcileMissingProfiles,
    syncMasterUsersRegistry,
    syncAllUsersToDatabase
  };
}
