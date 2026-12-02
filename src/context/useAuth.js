import { useState, useEffect } from 'react';
import { supabase, clearStaleSupabaseAuthStorage } from '../supabase/client';
import dbStorage from '../utils/dbStorage';
import {
  hashPassword,
  verifyPassword,
  getStoredUserSession,
  persistUserSession,
  clearStoredUserSession,
  loginRateLimiter
} from '../utils/security';
import { isAllowedCompanyEmail, matchUserByEmail } from '../utils/userMatcher';
import {
  INITIAL_USERS,
  ROLE_PRESETS,
  getDefaultRolePosition,
  resolveEffectivePermittedPages,
  extractRevokedDefaultModules
} from '../constants/roles';
import { barcodeAudio } from '../utils/barcodeAudio';
import { isUUID } from '../utils/appContextHelpers';
import {
  getStoredAutoLogoutConfig,
  getSessionAuthTimestamp,
  setSessionAuthTimestamp,
  clearSessionAuthTimestamp,
  getStoredLogoutNotice,
  setStoredLogoutNotice,
  clearStoredLogoutNotice,
  isSessionExpiredBySchedule,
  formatConfigTimeTo12Hour,
  formatLocalTime
} from '../utils/autoLogoutManager';

const isTransientAuthError = (errOrMsg) => {
  if (!errOrMsg) return false;
  if (typeof errOrMsg === 'object') {
    if (errOrMsg.isAuthTimeout) return true;
    const status = Number(errOrMsg.status || errOrMsg.code || 0);
    if (status >= 500 || status === 408 || status === 522) return true;
  }
  const msg = typeof errOrMsg === 'string'
    ? errOrMsg
    : String(errOrMsg.message || errOrMsg.error_description || errOrMsg.code || '');
  return /timed out|timeout|statement timeout|57014|522|502|503|504|fetch failed|failed to fetch|network|<!doctype html/i.test(msg);
};

const withAuthTimeout = (promise, ms, label = 'auth request') => {
  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.isAuthTimeout = true;
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timerId));
};

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function useAuth({
  usersList,
  setUsersList,
  showToast,
  hydrateFromSupabase,
  broadcastCloudEvent,
  syncMasterUsersRegistry,
  setActiveTab
}) {
  // Synchronous multi-tier session resolution (LocalStorage + SessionStorage + Cookie)
  const [currentUser, setCurrentUser] = useState(() => {
    try {
      const savedUser = getStoredUserSession();
      if (savedUser && typeof savedUser === 'object' && savedUser.email) {
        // Guard: If the stored session already crossed the daily 12:00 AM reset boundary
        // overnight, expire it synchronously BEFORE render so useCloudSync never fires
        // a heavy full hydration storm against a cold Supabase instance prior to logout.
        const autoLogoutCfg = getStoredAutoLogoutConfig();
        const authTs = getSessionAuthTimestamp();
        if (autoLogoutCfg?.enabled && authTs && isSessionExpiredBySchedule(authTs, autoLogoutCfg.logout_time)) {
          const localTimeStr = formatLocalTime(new Date());
          const scheduledTimeStr = formatConfigTimeTo12Hour(autoLogoutCfg.logout_time);
          if (!getStoredLogoutNotice()) {
            setStoredLogoutNotice({
              reason: 'SCHEDULED_DAILY_RESET_ON_WAKE',
              scheduledTime: scheduledTimeStr,
              deviceLocalTime: localTimeStr,
              timestamp: new Date().toISOString(),
              message: `Your session ended at ${localTimeStr} pursuant to the daily ${scheduledTimeStr} session refresh policy. Re-authenticate to access updated system records.`
            });
          }
          clearStoredUserSession();
          clearSessionAuthTimestamp();
          clearStaleSupabaseAuthStorage();
          dbStorage.removeItem('mdc_current_user').catch(() => {});
          return null;
        }

        if (savedUser.role === 'parts_management') {
          savedUser.permittedPages = ROLE_PRESETS.parts_management || ['request-parts', 'scan-in', 'multi-site', 'feedback'];
        } else if (savedUser.role === 'site_supervisor') {
          savedUser.permittedPages = ROLE_PRESETS.site_supervisor || ['request-parts', 'scan-in', 'multi-site', 'user-access', 'feedback'];
        } else if (savedUser.role === 'admin') {
          savedUser.permittedPages = resolveEffectivePermittedPages(
            'admin',
            savedUser.permittedPages,
            savedUser.revokedDefaultModules || []
          );
        }
        return savedUser;
      }
    } catch (e) {
      console.warn('Error loading user session:', e);
    }
    return null;
  });

  const [pendingFirstTimeUser, setPendingFirstTimeUser] = useState(null);
  const [isInitialSyncing, setIsInitialSyncing] = useState(false);

  // Asynchronous safety-net recovery from IndexedDB (dbStorage) and active Supabase Auth session on app mount
  useEffect(() => {
    let isMounted = true;

    const recoverPersistedSession = async () => {
      let deletedIds = [];
      try {
        deletedIds = JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || '[]').map(s => String(s).toLowerCase());
      } catch (e) {}

      // If already resolved synchronously, ensure all storage tiers are aligned and user is not deleted
      if (currentUser) {
        if (deletedIds.includes(currentUser.id?.toLowerCase()) || deletedIds.includes(currentUser.email?.toLowerCase())) {
          clearStoredUserSession();
          setCurrentUser(null);
          return;
        }
        persistUserSession(currentUser);
        dbStorage.setItem('mdc_current_user', currentUser);
        if (!getSessionAuthTimestamp()) setSessionAuthTimestamp(Date.now());
        if (!supabase) return;
      }

      // If the user was just auto-logged out, do NOT attempt to recover a stale Supabase session
      if (!currentUser && getStoredLogoutNotice()) {
        clearStaleSupabaseAuthStorage();
        return;
      }

      // 1. Recover from Supabase Auth active cloud session if available
      if (supabase) {
        try {
          const { data: sessionData, error: sessionErr } = await withAuthTimeout(
            supabase.auth.getSession(),
            4000,
            'auth.getSession'
          );
          if (sessionErr) {
            clearStaleSupabaseAuthStorage();
          }
          const authEmail = sessionData?.session?.user?.email;
          if (isMounted && authEmail) {
            const cleanAuthEmail = authEmail.trim().toLowerCase();
            if (deletedIds.includes(cleanAuthEmail)) {
              clearStoredUserSession();
              return;
            }

            const { data: dbProf, error: profError } = await withAuthTimeout(
              supabase
                .from('profiles')
                .select('id, email, full_name, role, role_position, site_id, has_set_password, is_active, is_deleted, created_at, updated_at')
                .ilike('email', cleanAuthEmail)
                .maybeSingle(),
              5000,
              'profiles.select'
            );

            if (profError) {
              const errMsg = String(profError?.message || '');
              const errStatus = Number(profError?.status || 0);
              const isTransientServerErr =
                errStatus >= 500 ||
                errStatus === 0 ||
                /timed out|timeout|522|502|503|504|fetch failed|failed to fetch|network|<!doctype html/i.test(errMsg);

              console.warn('[useAuth] Failed to fetch profile for session:', errMsg.slice(0, 200));

              if (isTransientServerErr) {
                // Do NOT log out an active user when Supabase is temporarily unreachable / 522.
                if (currentUser) return;
                const cachedMatch = matchUserByEmail(usersList, cleanAuthEmail);
                if (isMounted && cachedMatch && cachedMatch.hasSetPassword && cachedMatch.isActive !== false && !cachedMatch.isDeleted) {
                  persistUserSession(cachedMatch);
                  dbStorage.setItem('mdc_current_user', cachedMatch);
                  setCurrentUser(cachedMatch);
                }
                return;
              }

              clearStoredUserSession();
              await dbStorage.removeItem('mdc_current_user');
              setCurrentUser(null);
              return;
            }

            if (isMounted && dbProf && !dbProf.is_deleted && !deletedIds.includes(dbProf.id?.toLowerCase())) {
              const { data: dbPerms } = await supabase
                .from('user_page_permissions')
                .select('page_id')
                .eq('user_id', dbProf.id);

              const resolvedRole = dbProf.role || 'user';
              const resolvedPosition = dbProf.role_position || getDefaultRolePosition(resolvedRole);
              const rawDbPerms = (dbPerms || []).map(p => p.page_id);
              const revokedDefaultModules = extractRevokedDefaultModules(rawDbPerms);
              const perms = resolveEffectivePermittedPages(resolvedRole, rawDbPerms, revokedDefaultModules);

              const hasSet = Boolean(dbProf.has_set_password);
              const isDeleted = dbProf.is_deleted === true ||
                deletedIds.includes(cleanAuthEmail) ||
                deletedIds.includes(dbProf.id?.toLowerCase());

              if (!hasSet || dbProf.is_active === false || isDeleted) {
                clearStoredUserSession();
                await dbStorage.removeItem('mdc_current_user');
                setCurrentUser(null);
                if (!hasSet && dbProf.is_active !== false && !isDeleted) {
                  setPendingFirstTimeUser({
                    id: dbProf.id,
                    email: dbProf.email,
                    fullName: dbProf.full_name || cleanAuthEmail.split('@')[0],
                    role: resolvedRole,
                    rolePosition: resolvedPosition,
                    siteId: dbProf.site_id || 'site-dc',
                    hasSetPassword: false
                  });
                }
                return;
              }

              const previousSavedUser = getStoredUserSession();
              const isBranchPortalUser = resolvedRole === 'parts_management' || resolvedRole === 'site_supervisor';
              const prevSite = String(previousSavedUser?.siteId || previousSavedUser?.site_id || '').trim().toLowerCase();
              const nextSite = String(dbProf.site_id || '').trim().toLowerCase();
              if (
                isBranchPortalUser &&
                previousSavedUser &&
                String(previousSavedUser.email || '').trim().toLowerCase() === cleanAuthEmail &&
                prevSite &&
                nextSite &&
                prevSite !== nextSite
              ) {
                try {
                  localStorage.removeItem('mdc_local_data_owner');
                  localStorage.removeItem('mdc_branch_inventory_updated_at');
                  localStorage.removeItem('mdc_inventory_units_updated_at');
                  localStorage.removeItem('mdc_shipments');
                  localStorage.removeItem('mdc_users');
                  sessionStorage.removeItem('mdc_users');
                } catch (e) {}
                clearStoredUserSession();
                clearSessionAuthTimestamp();
                await dbStorage.removeItem('mdc_current_user');
                await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
                setCurrentUser(null);
                showToast('Your assigned branch site was updated by DC. Please sign in again to load your new branch.', 'warning');
                return;
              }

              const recoveredUser = {
                id: dbProf.id,
                email: dbProf.email,
                fullName: dbProf.full_name || cleanAuthEmail.split('@')[0],
                role: resolvedRole,
                rolePosition: resolvedPosition,
                siteId: dbProf.site_id || 'site-dc',
                hasSetPassword: true,
                passwordHash: null,
                isActive: true,
                permittedPages: perms,
                revokedDefaultModules
              };

              persistUserSession(recoveredUser);
              dbStorage.setItem('mdc_current_user', recoveredUser);
              setCurrentUser(recoveredUser);
              return;
            }

            const matched = matchUserByEmail(usersList, cleanAuthEmail);
            if (isMounted && matched) {
              const isDeleted = deletedIds.includes(matched.id?.toLowerCase()) ||
                deletedIds.includes(matched.email?.toLowerCase()) ||
                matched.isDeleted === true;

              if (isDeleted || !matched.hasSetPassword || matched.isActive === false) {
                clearStoredUserSession();
                await dbStorage.removeItem('mdc_current_user');
                setCurrentUser(null);
                if (!matched.hasSetPassword && matched.isActive !== false && !isDeleted) {
                  setPendingFirstTimeUser(matched);
                }
                return;
              }

              persistUserSession(matched);
              dbStorage.setItem('mdc_current_user', matched);
              setCurrentUser(matched);
              return;
            }
          }
        } catch (e) {
          console.debug('Supabase session recovery note:', e);
        }
      }

      // 2. Recover from IndexedDB if in local mode or offline dev
      try {
        const dbUser = await dbStorage.getItem('mdc_current_user');
        if (isMounted && dbUser && typeof dbUser === 'object' && dbUser.email) {
          const isDeleted = deletedIds.includes(dbUser.id?.toLowerCase()) ||
            deletedIds.includes(dbUser.email?.toLowerCase()) ||
            dbUser.isDeleted === true;

          if (isDeleted || !dbUser.hasSetPassword || dbUser.isActive === false) {
            clearStoredUserSession();
            await dbStorage.removeItem('mdc_current_user');
            setCurrentUser(null);
            if (!dbUser.hasSetPassword && dbUser.isActive !== false && !isDeleted) {
              setPendingFirstTimeUser(dbUser);
            }
            return;
          }

          if (dbUser.role === 'parts_management') {
            dbUser.permittedPages = ROLE_PRESETS.parts_management || ['request-parts', 'scan-in', 'multi-site', 'feedback'];
          } else if (dbUser.role === 'site_supervisor') {
            dbUser.permittedPages = ROLE_PRESETS.site_supervisor || ['request-parts', 'scan-in', 'multi-site', 'user-access', 'feedback'];
          } else if (dbUser.role === 'admin') {
            dbUser.permittedPages = resolveEffectivePermittedPages(
              'admin',
              dbUser.permittedPages,
              dbUser.revokedDefaultModules || []
            );
          }
          persistUserSession(dbUser);
          setCurrentUser(dbUser);
          return;
        }
      } catch (e) {
        console.debug('IndexedDB session recovery note:', e);
      }
    };

    recoverPersistedSession();

    return () => {
      isMounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync currentUser session to LocalStorage, SessionStorage, Cookie, & IndexedDB
  useEffect(() => {
    if (currentUser && typeof currentUser === 'object' && currentUser.email) {
      try {
        persistUserSession(currentUser);
        dbStorage.setItem('mdc_current_user', currentUser);
      } catch (e) {
        console.warn('Could not persist currentUser session:', e);
      }
    }
  }, [currentUser]);

  // Keep currentUser in sync with latest usersList updates from cloud/peers without infinite re-render loops
  useEffect(() => {
    if (currentUser) {
      let deletedIds = [];
      try {
        deletedIds = JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || '[]').map(s => String(s).toLowerCase());
      } catch (e) {}

      if (deletedIds.includes(currentUser.id?.toLowerCase()) || deletedIds.includes(currentUser.email?.toLowerCase())) {
        signOut();
        return;
      }

      if (Array.isArray(usersList) && usersList.length > 0) {
        const match = usersList.find(u =>
          (currentUser.id && u.id?.toLowerCase() === currentUser.id.toLowerCase()) ||
          (u.email && currentUser.email && u.email.toLowerCase() === currentUser.email.toLowerCase())
        );

        // Security Guard 1: If current user is explicitly deleted, sign out
        if (match && match.isDeleted === true) {
          signOut();
          showToast('Your account is no longer registered. You have been signed out.', 'warning');
          return;
        }

        // Security Guard 2: If user was deactivated
        if (match && match.isActive === false) {
          signOut();
          showToast('Your account has been deactivated. You have been signed out.', 'warning');
          return;
        }

        // Security Guard 3: If user is missing from usersList, PRESERVE them in usersList rather than signing out!
        if (!match) {
          setUsersList(prev => {
            const exists = (prev || []).some(u =>
              (currentUser.id && u.id?.toLowerCase() === currentUser.id.toLowerCase()) ||
              (u.email && currentUser.email && u.email.toLowerCase() === currentUser.email.toLowerCase())
            );
            if (exists) return prev;
            const next = [...(prev || []), currentUser];
            try {
              localStorage.setItem('mdc_users', JSON.stringify(next));
              sessionStorage.setItem('mdc_users', JSON.stringify(next));
              dbStorage.setItem('mdc_users', next);
            } catch (e) {}
            return next;
          });
          return;
        }

        // Security Guard 4: If neither currentUser nor match has a password set, require password setup
        if (currentUser.hasSetPassword === false && (match.hasSetPassword === false || !match.hasSetPassword)) {
          signOut();
          if (setPendingFirstTimeUser) setPendingFirstTimeUser(match);
          showToast('Password creation pending: Please set your password before logging in.', 'info');
          return;
        }

        if (match) {
          const isBranchPortalUser = currentUser.role === 'parts_management' || currentUser.role === 'site_supervisor';
          const currentSiteNorm = String(currentUser.siteId || currentUser.site_id || '').trim().toLowerCase();
          const matchSiteNorm = String(match.siteId || match.site_id || '').trim().toLowerCase();
          if (isBranchPortalUser && currentSiteNorm && matchSiteNorm && currentSiteNorm !== matchSiteNorm) {
            try {
              localStorage.removeItem('mdc_local_data_owner');
              localStorage.removeItem('mdc_branch_inventory_updated_at');
              localStorage.removeItem('mdc_inventory_units_updated_at');
              localStorage.removeItem('mdc_shipments');
            } catch (e) {}
            signOut();
            showToast('Your assigned branch site was changed by an administrator. Please sign in again to load your new branch.', 'warning');
            return;
          }

          const permsMatch = Array.isArray(match.permittedPages) && Array.isArray(currentUser.permittedPages)
            ? match.permittedPages.length === currentUser.permittedPages.length && match.permittedPages.every((p, i) => p === currentUser.permittedPages[i])
            : JSON.stringify(match.permittedPages) === JSON.stringify(currentUser.permittedPages);

          const hasDiff =
            (match.fullName && match.fullName !== currentUser.fullName) ||
            (match.role && match.role !== currentUser.role) ||
            (match.rolePosition && match.rolePosition !== currentUser.rolePosition) ||
            (match.siteId && match.siteId !== currentUser.siteId) ||
            (match.isActive !== undefined && match.isActive !== currentUser.isActive) ||
            !permsMatch;

          if (hasDiff) {
            setCurrentUser(prev => {
              if (!prev) return null;
              return {
                ...prev,
                ...match,
                passwordHash: match.passwordHash || prev.passwordHash
              };
            });
          }
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usersList, currentUser?.id, currentUser?.email, currentUser?.role, currentUser?.isActive, currentUser?.rolePosition]);

  // Revoke an active local session when another client deletes, deactivates, or resets it.
  useEffect(() => {
    if (!currentUser) return undefined;

    const matchesCurrentUser = (userId, email) => {
      const normalizedId = String(userId || '').trim().toLowerCase();
      const normalizedEmail = String(email || '').trim().toLowerCase();
      return (normalizedId && normalizedId === String(currentUser.id || '').toLowerCase()) ||
        (normalizedEmail && normalizedEmail === String(currentUser.email || '').toLowerCase());
    };

    const revokeIfCurrentUser = async (userId, email, reason, clearBranchCache = false) => {
      if (matchesCurrentUser(userId, email)) {
        if (clearBranchCache) {
          try {
            localStorage.removeItem('mdc_local_data_owner');
            localStorage.removeItem('mdc_branch_inventory_updated_at');
            localStorage.removeItem('mdc_inventory_units_updated_at');
            localStorage.removeItem('mdc_shipments');
            localStorage.removeItem('mdc_users');
            sessionStorage.removeItem('mdc_users');
          } catch (e) {}
        }
        await signOut();
        showToast(`Your session was terminated: ${reason}. You have been signed out.`, 'warning');
      }
    };

    const isBranchPortalUser = currentUser.role === 'parts_management' || currentUser.role === 'site_supervisor';
    const currentSiteNorm = String(currentUser.siteId || currentUser.site_id || '').trim().toLowerCase();

    let broadcastBus = null;
    let profileChannel = null;
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        broadcastBus = new BroadcastChannel('mdc_sync_bus');
        broadcastBus.onmessage = (event) => {
          const payload = event.data?.payload;
          if (event.data?.type === 'USER_REGISTRY_UPDATED' && payload?.action === 'DELETE') {
            revokeIfCurrentUser(payload.userId, payload.email, 'Account deleted');
          } else if (event.data?.type === 'USER_REGISTRY_UPDATED' &&
            ((payload?.userId && matchesCurrentUser(payload.userId, payload.email)) ||
              (!payload?.userId && matchesCurrentUser(null, payload?.email)))) {
            const remoteSiteId = payload.siteId || payload.site_id;
            const remoteSiteNorm = String(remoteSiteId || '').trim().toLowerCase();
            if (isBranchPortalUser && remoteSiteNorm && currentSiteNorm && remoteSiteNorm !== currentSiteNorm) {
              revokeIfCurrentUser(
                payload.userId,
                payload.email,
                'Assigned branch site was changed by an administrator. Please sign in again',
                true
              );
            } else if (remoteSiteId) {
              setCurrentUser(prev => prev ? { ...prev, siteId: remoteSiteId } : prev);
            }
          } else if (event.data?.type === 'FORCE_LOGOUT_USER') {
            const clearCache = Boolean(payload?.siteChanged || /site|branch/i.test(String(payload?.reason || '')));
            revokeIfCurrentUser(payload?.userId, payload?.email, payload?.reason || 'Terminated by administrator', clearCache);
          }
        };
      }

      if (supabase && typeof supabase.channel === 'function') {
        profileChannel = supabase
          .channel(`mdc-session-guard-${currentUser.id || currentUser.email}`)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, (event) => {
            const record = event.new || event.old || {};
            if (event.eventType === 'DELETE' || record.is_deleted === true || record.is_active === false || record.has_set_password === false) {
              revokeIfCurrentUser(
                record.id,
                record.email,
                event.eventType === 'DELETE' || record.is_deleted ? 'Account deleted' : record.is_active === false ? 'Account deactivated' : 'Password creation required'
              );
            } else if (event.eventType === 'UPDATE' && matchesCurrentUser(record.id, record.email) && record.site_id) {
              const remoteSiteNorm = String(record.site_id).trim().toLowerCase();
              if (isBranchPortalUser && currentSiteNorm && remoteSiteNorm !== currentSiteNorm) {
                revokeIfCurrentUser(
                  record.id,
                  record.email,
                  'Assigned branch site was changed by an administrator. Please sign in again',
                  true
                );
              } else {
                setCurrentUser(prev => prev ? { ...prev, siteId: record.site_id } : prev);
              }
            }
          })
          .subscribe();
      }
    } catch (e) {
      console.debug('Session revocation listener note:', e);
    }

    return () => {
      if (broadcastBus) broadcastBus.close();
      if (profileChannel) supabase.removeChannel(profileChannel);
    };
    // signOut and showToast are intentionally read from the active render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser?.id, currentUser?.email, currentUser?.role, currentUser?.siteId]);

  // Strict Permission Check Helper
  const canAccess = (pageId) => {
    if (!currentUser) return false;
    // 1. Superadmin has full unrestricted access to all modules
    if (currentUser.role === 'superadmin' || Boolean(currentUser.isSuperAdmin)) return true;

    // 2. All Stocks & Inventory and Drive Document Hub are strictly restricted to Superadmin;
    //    User Access Management is restricted to Superadmin and Site Supervisor (branch-scoped PMG team management only)
    if (pageId === 'all-stocks' || pageId === 'drive-hub') return false;
    if (pageId === 'user-access' && currentUser.role !== 'site_supervisor') return false;

    // 3. Deactivated accounts have zero access
    if (currentUser.isActive === false) return false;

    // 4. Regular users (role: 'user') only have view & export access to Planning & Reports modules (excluding operations)
    if (currentUser.role === 'user') {
      return ROLE_PRESETS.user.includes(pageId);
    }

    // 5. Site Supervisor role: Full PMG portal access + branch-scoped Site PMG Team Management
    if (currentUser.role === 'site_supervisor') {
      return (ROLE_PRESETS.site_supervisor || ['request-parts', 'scan-in', 'multi-site', 'user-access', 'feedback']).includes(pageId);
    }

    // 6. Parts Management (PMG) role: Allow all pages in ROLE_PRESETS.parts_management
    if (currentUser.role === 'parts_management') {
      return (ROLE_PRESETS.parts_management || ['request-parts', 'scan-in', 'multi-site', 'feedback']).includes(pageId);
    }

    // 6. Check explicit permitted pages assigned by Superadmin for admin accounts
    if (Array.isArray(currentUser.permittedPages)) {
      return currentUser.permittedPages.includes(pageId);
    }

    // 7. Fallback preset if permittedPages is not set on legacy user
    const fallbackPreset = ROLE_PRESETS[currentUser.role] || ROLE_PRESETS.user;
    return fallbackPreset.includes(pageId) && pageId !== 'user-access' && pageId !== 'all-stocks';
  };



  // 1. Verify Company Email during Login (Authoritative Database First)
  const verifyLoginEmail = async (rawEmail) => {
    const email = rawEmail.trim().toLowerCase();

    // Security Guard: Rate limiter to block automated email harvesting & brute force
    const rateCheck = loginRateLimiter.checkLimit(email);
    if (!rateCheck.allowed) {
      return {
        success: false,
        error: rateCheck.message
      };
    }

    if (!isAllowedCompanyEmail(email)) {
      return {
        success: false,
        error: 'Access restricted: Please sign in using company email address.'
      };
    }

    let deletedSet = new Set();
    try {
      const local = JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || '[]');
      local.forEach(id => { if (id) deletedSet.add(String(id).toLowerCase().trim()); });
    } catch (e) {}

    let user = null;
    let rpcTimedOut = false;

    // Clear any leftover/expired Supabase auth tokens before pre-login queries so
    // supabase.rpc / supabase.from never stall waiting on a dead refresh token (400 Invalid Refresh Token).
    if (!currentUser) {
      clearStaleSupabaseAuthStorage();
    }

    // 1. Direct PostgreSQL query / RPC as PRIMARY authority
    if (supabase) {
      try {
        let rpcResolved = false;
        try {
          const { data: creds, error: rpcErr } = await withAuthTimeout(
            supabase.rpc('verify_login_credentials', {
              p_email: email,
              p_password: ''
            }),
            10000,
            'verify_login_credentials'
          );

          if (rpcErr && isTransientAuthError(rpcErr)) {
            rpcTimedOut = true;
            console.warn('[useAuth] verify_login_credentials transient error; falling back to local cache:', rpcErr.message);
          } else if (!rpcErr && creds && creds.exists === false) {
            rpcResolved = true;
          } else if (!rpcErr && creds && (creds.exists === true || creds.success === true)) {
            rpcResolved = true;

            if (creds.is_deleted) {
              return {
                success: false,
                error: 'This account has been deleted. Please contact DC if there is an issue with login.'
              };
            }

            const userId = creds.id || creds.user_id;
            deletedSet.delete(email);
            if (userId) deletedSet.delete(String(userId).toLowerCase());

            if (creds.is_active === false || creds.isActive === false) {
              return {
                success: false,
                error: 'This account has been deactivated. Please contact DC if there is an issue with login.'
              };
            }

            const resolvedRole = creds.role || 'user';
            const resolvedPosition = creds.role_position || creds.rolePosition || getDefaultRolePosition(resolvedRole);
            const rawPerms = creds.permitted_pages || creds.permittedPages;
            const revokedDefaultModules = extractRevokedDefaultModules(rawPerms);
            const perms = resolveEffectivePermittedPages(resolvedRole, rawPerms, revokedDefaultModules);

            const hasPasswordSet = (creds.has_set_password !== undefined)
              ? Boolean(creds.has_set_password)
              : (creds.needs_password_setup !== undefined ? !creds.needs_password_setup : Boolean(creds.hasSetPassword));

            user = {
              id: userId,
              email: creds.email,
              fullName: creds.full_name || creds.fullName || email.split('@')[0],
              role: resolvedRole,
              rolePosition: resolvedPosition,
              siteId: creds.site_id || creds.siteId || 'site-dc',
              siteCode: creds.site_code || creds.siteCode || undefined,
              siteName: creds.site_name || creds.siteName || undefined,
              hasSetPassword: hasPasswordSet,
              passwordHash: null,
              isActive: true,
              permittedPages: perms,
              revokedDefaultModules
            };
          }
        } catch (rpcEx) {
          if (isTransientAuthError(rpcEx)) {
            rpcTimedOut = true;
            console.warn('[useAuth] verify_login_credentials timed out; falling back to local cache');
          }
          // RPC may not be deployed yet; fallback to direct table query
        }

        if (!rpcResolved && !rpcTimedOut) {
          const { data: dbProf } = await withAuthTimeout(
            supabase
              .from('profiles')
              .select('id, email, full_name, role, role_position, site_id, has_set_password, is_active, is_deleted')
              .ilike('email', email)
              .maybeSingle(),
            5000,
            'profiles lookup'
          );

          if (dbProf) {
            if (dbProf.is_deleted) {
              return {
                success: false,
                error: 'This account has been deleted. Please contact DC if there is an issue with login.'
              };
            }

            // Active database user found: unblock immediately
            deletedSet.delete(email);
            if (dbProf.id) deletedSet.delete(String(dbProf.id).toLowerCase());

            if (dbProf.is_active === false) {
              return {
                success: false,
                error: 'This account has been deactivated. Please contact DC if there is an issue with login.'
              };
            }

            const { data: dbPerms } = await withAuthTimeout(
              supabase
                .from('user_page_permissions')
                .select('page_id')
                .eq('user_id', dbProf.id),
              4000,
              'user_page_permissions lookup'
            );

            const resolvedRole = dbProf.role || 'user';
            const resolvedPosition = dbProf.role_position || getDefaultRolePosition(resolvedRole);
            const rawDbPerms = (dbPerms || []).map(p => p.page_id);
            const revokedDefaultModules = extractRevokedDefaultModules(rawDbPerms);
            const perms = resolveEffectivePermittedPages(resolvedRole, rawDbPerms, revokedDefaultModules);

            const hasPasswordSet = Boolean(dbProf.has_set_password);

            user = {
              id: dbProf.id,
              email: dbProf.email,
              fullName: dbProf.full_name || email.split('@')[0],
              role: resolvedRole,
              rolePosition: resolvedPosition,
              siteId: dbProf.site_id || 'site-dc',
              hasSetPassword: hasPasswordSet,
              passwordHash: null,
              isActive: true,
              permittedPages: perms,
              revokedDefaultModules
            };
          }
        }
      } catch (e) {
        console.warn('Supabase profiles verification note:', e.message);
      }
    }

    // 2. Check saved_records registry if profiles table query did not resolve a user
    if (!user && supabase && !rpcTimedOut) {
      try {
        const { data: regDoc, error: regErr } = await withAuthTimeout(
          supabase
            .from('saved_records')
            .select('snapshot_data')
            .eq('id', 'master_users_registry')
            .maybeSingle(),
          5000,
          'master_users_registry lookup'
        );

        if (!regErr && regDoc) {
          const regUsers = regDoc.snapshot_data?.users || [];
          const regDeleted = (regDoc.snapshot_data?.deletedUserIds || []).map(s => String(s).toLowerCase().trim());

          const matchedFromReg = matchUserByEmail(regUsers, email);
          if (matchedFromReg && !regDeleted.includes(email) && !regDeleted.includes(matchedFromReg.id?.toLowerCase())) {
            deletedSet.delete(email);
            if (matchedFromReg.id) deletedSet.delete(String(matchedFromReg.id).toLowerCase());
            const regRole = matchedFromReg.role || 'user';
            const regRevoked = Array.from(new Set([
              ...extractRevokedDefaultModules(matchedFromReg.permittedPages),
              ...(matchedFromReg.revokedDefaultModules || [])
            ]));
            user = {
              ...matchedFromReg,
              permittedPages: resolveEffectivePermittedPages(regRole, matchedFromReg.permittedPages, regRevoked),
              revokedDefaultModules: regRevoked,
              hasSetPassword: Boolean(matchedFromReg.hasSetPassword || matchedFromReg.passwordHash),
              passwordHash: matchedFromReg.passwordHash || null,
              isActive: matchedFromReg.isActive ?? true
            };
          } else if (regDeleted.includes(email)) {
            return {
              success: false,
              error: 'This account has been deleted. Please contact DC if there is an issue with login.'
            };
          }
        }
      } catch (e) {}
    }

    // 3. Fallback to local memory / storage / INITIAL_USERS if not found in cloud
    if (!user) {
      const activeCandidates = (usersList || []).filter(u => !deletedSet.has(u.id?.toLowerCase()) && !deletedSet.has(u.email?.toLowerCase()));
      user = matchUserByEmail(activeCandidates, email);
      if (!user) {
        try {
          const localUsers = JSON.parse(localStorage.getItem('mdc_users') || sessionStorage.getItem('mdc_users') || '[]');
          const activeLocal = (localUsers || []).filter(u => !deletedSet.has(u.id?.toLowerCase()) && !deletedSet.has(u.email?.toLowerCase()));
          user = matchUserByEmail(activeLocal, email);
        } catch (e) {}
      }
      if (!user && Array.isArray(INITIAL_USERS)) {
        const activeInitial = INITIAL_USERS.filter(u => !deletedSet.has(u.id?.toLowerCase()) && !deletedSet.has(u.email?.toLowerCase()));
        user = matchUserByEmail(activeInitial, email);
      }
    }

    if (!user || deletedSet.has(user.id?.toLowerCase()) || deletedSet.has(user.email?.toLowerCase())) {
      return {
        success: false,
        error: 'This email is not registered. Please contact DC if there is an issue with login or to provision your account.'
      };
    }

    // Keep client state & storage updated with the authoritative user record
    setUsersList(prev => {
      const next = [...(prev || []).filter(u => u.id !== user.id && u.email?.toLowerCase() !== email && !deletedSet.has(u.id?.toLowerCase()) && !deletedSet.has(u.email?.toLowerCase())), user];
      try {
        localStorage.setItem('mdc_users', JSON.stringify(next));
        sessionStorage.setItem('mdc_users', JSON.stringify(next));
        dbStorage.setItem('mdc_users', next);
      } catch (e) {}
      return next;
    });

    if (!user.isActive) {
      return {
        success: false,
        error: 'This account has been deactivated. Please contact DC if there is an issue with login.'
      };
    }

    const hasSet = Boolean(user.hasSetPassword || user.passwordHash);

    return {
      success: true,
      user,
      hasSetPassword: hasSet
    };
  };

  // 2. Authenticate Returning User with Password (Authoritative Database First)
  const signInWithPassword = async (rawEmail, password, captchaToken = null, options = {}) => {
    const onStatusChange = typeof options?.onStatusChange === 'function' ? options.onStatusChange : null;
    const cleanEmail = (rawEmail || '').trim().toLowerCase();
    const cleanPassword = (password || '').trim();

    // Security Guard: Check brute-force lockout at engine layer
    const rateCheck = loginRateLimiter.checkLimit(cleanEmail);
    if (!rateCheck.allowed) {
      return {
        success: false,
        error: rateCheck.message
      };
    }

    if (!isAllowedCompanyEmail(cleanEmail)) {
      return {
        success: false,
        error: 'Access restricted: Please sign in using company email address.'
      };
    }

    // Server-side Cloudflare Turnstile siteverify gate
    const turnstileConfigured = Boolean(import.meta.env?.VITE_CLOUDFLARE_TURNSTILE_SITE_KEY);
    const isDevBypass = Boolean(import.meta.env?.DEV) && captchaToken === 'dev-bypass-token';

    if (turnstileConfigured && !isDevBypass) {
      if (typeof captchaToken !== 'string' || !captchaToken || captchaToken === 'dev-bypass-token') {
        return {
          success: false,
          error: 'Please complete the security verification check before signing in.'
        };
      }

      try {
        const verifyRes = await fetch('/api/verify-turnstile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: captchaToken })
        });
        const verifyData = await verifyRes.json().catch(() => ({}));
        const isLocalDevHost = Boolean(import.meta.env?.DEV) &&
          typeof window !== 'undefined' &&
          ['localhost', '127.0.0.1'].includes(window.location.hostname);

        if (verifyRes.status === 404 && isLocalDevHost) {
          console.debug('[Auth] Local Vite dev server has no /api/verify-turnstile route; proceeding with client Turnstile token.');
        } else if (!verifyRes.ok || !verifyData?.success) {
          return {
            success: false,
            error: 'Security verification failed or expired. Please complete the check and try again.'
          };
        }
      } catch {
        return {
          success: false,
          error: 'Unable to verify security check. Please try again.'
        };
      }
    }

    let deletedSet = new Set();
    try {
      const local = JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || '[]');
      local.forEach(id => { if (id) deletedSet.add(String(id).toLowerCase().trim()); });
    } catch (e) {}

    let user = null;
    let rpcPasswordVerified = false;
    let rpcTimedOut = false;

    if (!currentUser) {
      clearStaleSupabaseAuthStorage();
    }

    // 1. Direct PostgreSQL query / RPC as PRIMARY authority
    if (supabase) {
      try {
        let rpcResolved = false;
        try {
          const { data: creds, error: rpcErr } = await withAuthTimeout(
            supabase.rpc('verify_login_credentials', {
              p_email: cleanEmail,
              p_password: cleanPassword
            }),
            12000,
            'verify_login_credentials'
          );

          if (rpcErr && isTransientAuthError(rpcErr)) {
            rpcTimedOut = true;
            console.warn('[useAuth] signIn verify_login_credentials transient error; continuing to auth fallback:', rpcErr.message);
          } else if (!rpcErr && creds && creds.locked === true) {
            return {
              success: false,
              locked: true,
              error: creds.error || 'Too many failed login attempts. Account is temporarily locked for security.'
            };
          } else if (!rpcErr && creds && (creds.exists === true || creds.success === true)) {
            rpcResolved = true;

            if (creds.is_deleted) {
              return {
                success: false,
                error: 'This account has been deleted. Please contact DC if there is an issue with login.'
              };
            }

            const userId = creds.id || creds.user_id;
            deletedSet.delete(cleanEmail);
            if (userId) deletedSet.delete(String(userId).toLowerCase());

            if (creds.is_active === false || creds.isActive === false) {
              return {
                success: false,
                error: 'Account is deactivated. Please contact DC if there is an issue with login.'
              };
            }

            const resolvedRole = creds.role || 'user';
            const resolvedPosition = creds.role_position || creds.rolePosition || getDefaultRolePosition(resolvedRole);
            const rawPerms = creds.permitted_pages || creds.permittedPages;
            const revokedDefaultModules = extractRevokedDefaultModules(rawPerms);
            const perms = resolveEffectivePermittedPages(resolvedRole, rawPerms, revokedDefaultModules);

            const hasPasswordSet = (creds.has_set_password !== undefined)
              ? Boolean(creds.has_set_password)
              : (creds.needs_password_setup !== undefined ? !creds.needs_password_setup : Boolean(creds.hasSetPassword));

            user = {
              id: userId,
              email: creds.email,
              fullName: creds.full_name || creds.fullName || cleanEmail.split('@')[0],
              role: resolvedRole,
              rolePosition: resolvedPosition,
              siteId: creds.site_id || creds.siteId || 'site-dc',
              siteCode: creds.site_code || creds.siteCode || undefined,
              siteName: creds.site_name || creds.siteName || undefined,
              hasSetPassword: hasPasswordSet,
              passwordHash: null,
              sessionToken: creds.is_valid && creds.session_token ? creds.session_token : null,
              isActive: true,
              permittedPages: perms,
              revokedDefaultModules
            };

            if (creds.is_valid) {
              rpcPasswordVerified = true;
            }
          }
        } catch (rpcEx) {
          if (isTransientAuthError(rpcEx)) {
            rpcTimedOut = true;
            console.warn('[useAuth] signIn verify_login_credentials timed out; continuing with fallback');
          }
          // RPC may not be deployed yet; fallback to direct table query
        }

        if (!rpcResolved && !rpcTimedOut) {
          const { data: dbProf } = await withAuthTimeout(
            supabase
              .from('profiles')
              .select('id, email, full_name, role, role_position, site_id, has_set_password, is_active, is_deleted')
              .ilike('email', cleanEmail)
              .maybeSingle(),
            5000,
            'profiles lookup'
          );

          if (dbProf) {
            if (dbProf.is_deleted) {
              return {
                success: false,
                error: 'This account has been deleted. Please contact DC if there is an issue with login.'
              };
            }

            // Active database user found: unblock immediately
            deletedSet.delete(cleanEmail);
            if (dbProf.id) deletedSet.delete(String(dbProf.id).toLowerCase());

            if (dbProf.is_active === false) {
              return {
                success: false,
                error: 'Account is deactivated. Please contact DC if there is an issue with login.'
              };
            }

            const { data: dbPerms } = await withAuthTimeout(
              supabase
                .from('user_page_permissions')
                .select('page_id')
                .eq('user_id', dbProf.id),
              4000,
              'user_page_permissions lookup'
            );

            const resolvedRole = dbProf.role || 'user';
            const resolvedPosition = dbProf.role_position || getDefaultRolePosition(resolvedRole);
            const rawDbPerms = (dbPerms || []).map(p => p.page_id);
            const revokedDefaultModules = extractRevokedDefaultModules(rawDbPerms);
            const perms = resolveEffectivePermittedPages(resolvedRole, rawDbPerms, revokedDefaultModules);

            user = {
              id: dbProf.id,
              email: dbProf.email,
              fullName: dbProf.full_name || cleanEmail.split('@')[0],
              role: resolvedRole,
              rolePosition: resolvedPosition,
              siteId: dbProf.site_id || 'site-dc',
              hasSetPassword: Boolean(dbProf.has_set_password),
              passwordHash: null,
              isActive: true,
              permittedPages: perms,
              revokedDefaultModules
            };
          }
        }
      } catch (e) {
        console.warn('Supabase sign-in profile query note:', e.message);
      }
    }

    // 2. Check saved_records registry if profiles query did not resolve a user
    if (!user && supabase && !rpcTimedOut) {
      try {
        const { data: regDoc, error: regErr } = await withAuthTimeout(
          supabase
            .from('saved_records')
            .select('snapshot_data')
            .eq('id', 'master_users_registry')
            .maybeSingle(),
          5000,
          'master_users_registry lookup'
        );

        if (!regErr && regDoc) {
          const regUsers = regDoc.snapshot_data?.users || [];
          const regDeleted = (regDoc.snapshot_data?.deletedUserIds || []).map(s => String(s).toLowerCase().trim());

          const matchedFromReg = matchUserByEmail(regUsers, cleanEmail);
          if (matchedFromReg && !regDeleted.includes(cleanEmail) && !regDeleted.includes(matchedFromReg.id?.toLowerCase())) {
            deletedSet.delete(cleanEmail);
            if (matchedFromReg.id) deletedSet.delete(String(matchedFromReg.id).toLowerCase());
            const regRole = matchedFromReg.role || 'user';
            const regRevoked = Array.from(new Set([
              ...extractRevokedDefaultModules(matchedFromReg.permittedPages),
              ...(matchedFromReg.revokedDefaultModules || [])
            ]));
            user = {
              ...matchedFromReg,
              permittedPages: resolveEffectivePermittedPages(regRole, matchedFromReg.permittedPages, regRevoked),
              revokedDefaultModules: regRevoked,
              hasSetPassword: Boolean(matchedFromReg.hasSetPassword || matchedFromReg.passwordHash),
              passwordHash: matchedFromReg.passwordHash || null,
              isActive: matchedFromReg.isActive ?? true
            };
          } else if (regDeleted.includes(cleanEmail)) {
            return {
              success: false,
              error: 'This account has been deleted. Please contact DC if there is an issue with login.'
            };
          }
        }
      } catch (e) {}
    }

    // 3. Fallback to local memory / storage / INITIAL_USERS if not found in cloud
    if (!user) {
      const activeCandidates = (usersList || []).filter(u => !deletedSet.has(u.id?.toLowerCase()) && !deletedSet.has(u.email?.toLowerCase()));
      user = matchUserByEmail(activeCandidates, cleanEmail);
      if (!user) {
        try {
          const localUsers = JSON.parse(localStorage.getItem('mdc_users') || sessionStorage.getItem('mdc_users') || '[]');
          const activeLocal = (localUsers || []).filter(u => !deletedSet.has(u.id?.toLowerCase()) && !deletedSet.has(u.email?.toLowerCase()));
          user = matchUserByEmail(activeLocal, cleanEmail);
        } catch (e) {}
      }
      if (!user && Array.isArray(INITIAL_USERS)) {
        const activeInitial = INITIAL_USERS.filter(u => !deletedSet.has(u.id?.toLowerCase()) && !deletedSet.has(u.email?.toLowerCase()));
        user = matchUserByEmail(activeInitial, cleanEmail);
      }
    }

    if (!user || deletedSet.has(user.id?.toLowerCase()) || deletedSet.has(user.email?.toLowerCase())) {
      return { success: false, error: 'User account not found or has been deleted. Please contact DC if there is an issue with login.' };
    }

    if (!user.isActive) {
      return { success: false, error: 'Account is deactivated. Please contact DC if there is an issue with login.' };
    }

    // Auth Verification: 0. Server-side RPC verification, 1. Supabase Auth, 2. SHA-256 fallback
    let authPassed = Boolean(rpcPasswordVerified);
    let authErrorMessage = null;
    let hasNativeSession = false;

    if (!authPassed && supabase) {
      const authPayload = {
        email: user.email,
        password: cleanPassword
      };
      const attemptTimeouts = [12000, 15000];
      for (let attempt = 0; attempt < attemptTimeouts.length; attempt++) {
        if (attempt > 0) {
          onStatusChange?.('Waking authentication server — retrying automatically...');
          await sleepMs(1500);
        }
        try {
          const { data: authData, error: authError } = await withAuthTimeout(
            supabase.auth.signInWithPassword(authPayload),
            attemptTimeouts[attempt],
            `auth.signInWithPassword (attempt ${attempt + 1})`
          );
          if (!authError && authData?.session) {
            authPassed = true;
            hasNativeSession = true;
            authErrorMessage = null;
            break;
          } else if (authError) {
            authErrorMessage = authError.message;
            if (!isTransientAuthError(authError)) {
              break;
            }
          }
        } catch (e) {
          authErrorMessage = e?.message;
          if (!isTransientAuthError(e)) {
            break;
          }
        }
      }
    }

    // 2. Cryptographic Salted SHA-256 Hash Verification (checks user's configured passwordHash from database or cache)
    if (!authPassed) {
      if (user.passwordHash) {
        const isPasswordValid = await verifyPassword(cleanPassword, user.passwordHash);
        if (isPasswordValid) {
          authPassed = true;
        }
      }
    }

    if (!authPassed) {
      const rawErr = String(authErrorMessage || '');
      const isTransientAuthErr = isTransientAuthError(rawErr);

      barcodeAudio.playError();

      if (isTransientAuthErr) {
        return {
          success: false,
          isTransientError: true,
          error: 'Authentication server is temporarily unreachable (connection timed out). Please wait a moment and try again.'
        };
      }

      const failState = loginRateLimiter.recordFailure(cleanEmail);
      return {
        success: false,
        rateLimitRecorded: true,
        remainingAttempts: failState.remainingAttempts,
        locked: failState.locked,
        error: authErrorMessage && !authErrorMessage.includes('schema') && !authErrorMessage.includes('credentials')
          ? authErrorMessage
          : 'Incorrect password. Please try again or contact DC if you need a password reset.'
      };
    }

    loginRateLimiter.recordSuccess(cleanEmail);

    // Seamlessly promote authenticated user into native Supabase Auth session if not already acquired
    if (supabase && !hasNativeSession) {
      try {
        await withAuthTimeout(
          supabase.rpc('register_or_update_auth_user', {
            p_email: cleanEmail,
            p_password: cleanPassword,
            p_full_name: user.fullName || cleanEmail.split('@')[0],
            p_role: user.role || 'parts_management',
            p_site_id: (user.siteId && isUUID(user.siteId)) ? user.siteId : null,
            p_role_position: user.rolePosition || null,
            p_is_active: user.isActive !== false
          }),
          5000,
          'register_or_update_auth_user'
        );
        const { error: nativeSignInErr } = await withAuthTimeout(
          supabase.auth.signInWithPassword({
            email: cleanEmail,
            password: cleanPassword
          }),
          15000,
          'native auth.signInWithPassword'
        );
        if (!nativeSignInErr) {
          hasNativeSession = true;
        }
      } catch (promoteErr) {
        console.debug('Native auth session promotion note:', promoteErr?.message);
      }
    }

    // Update client state & storage with latest authenticated credentials
    setUsersList(prev => {
      const next = [...(prev || []).filter(u => u.id !== user.id && u.email?.toLowerCase() !== cleanEmail && !deletedSet.has(u.id?.toLowerCase()) && !deletedSet.has(u.email?.toLowerCase())), user];
      try {
        localStorage.setItem('mdc_users', JSON.stringify(next));
        sessionStorage.setItem('mdc_users', JSON.stringify(next));
        dbStorage.setItem('mdc_users', next);
      } catch (e) {}
      return next;
    });

    // Persist immediately across all tiers (LocalStorage, SessionStorage, Cookies, and IndexedDB)
    persistUserSession(user);
    dbStorage.setItem('mdc_current_user', user);
    setSessionAuthTimestamp(Date.now());
    clearStoredLogoutNotice();

    // Check data ownership marker against the logging-in user
    const localDataOwner = localStorage.getItem('mdc_local_data_owner');
    const isOwnerMatch = localDataOwner && (
      localDataOwner === user.id ||
      (user.email && localDataOwner.toLowerCase() === user.email.toLowerCase())
    );

    try {
      localStorage.setItem('mdc_local_data_owner', user.id);
    } catch (e) {}

    // Ensure calculated business data (forecasting, allocations, inventory snapshots) persists across sessions.
    // Set currentUser first so cloud hydration runs with an authenticated user context;
    // when !isOwnerMatch, FirstLoginLoadingScreen drives the initial hydration.
    setCurrentUser(user);
    if (!isOwnerMatch) {
      setIsInitialSyncing(true);
    } else if (typeof hydrateFromSupabase === 'function') {
      hydrateFromSupabase();
    }
    const hasDashboard = user.role === 'superadmin' || user.role === 'admin' || user.role === 'user' || user.permittedPages?.includes('dashboard');
    const initialPage = hasDashboard
      ? 'dashboard'
      : (user.role === 'site_supervisor'
          ? 'supervisor-dashboard'
          : user.role === 'parts_management'
          ? 'pmg-dashboard'
          : (user.permittedPages?.[0] || 'request-parts'));
    if (typeof setActiveTab === 'function') setActiveTab(initialPage);
    showToast(`Welcome back, ${user.fullName}!`, 'success');
    return { success: true, user };
  };

  // 3. First-Time Password Creation & Activation
  const createFirstTimePassword = async (rawEmail, newPassword) => {
    const cleanEmail = rawEmail.trim().toLowerCase();

    let deletedSet = new Set();
    try {
      const local = JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || '[]');
      local.forEach(id => { if (id) deletedSet.add(String(id).toLowerCase().trim()); });
    } catch (e) {}

    let user = null;
    // 1. Direct PostgreSQL query / RPC as PRIMARY authority
    if (supabase) {
      try {
        let rpcResolved = false;
        try {
          const { data: creds, error: rpcErr } = await supabase.rpc('verify_login_credentials', {
            p_email: cleanEmail,
            p_password: ''
          });

          if (!rpcErr && creds && (creds.exists === true || creds.success === true)) {
            rpcResolved = true;

            if (creds.is_deleted) {
              return { success: false, error: 'This account has been deleted. Please contact DC if there is an issue with login.' };
            }

            const userId = creds.id || creds.user_id;
            deletedSet.delete(cleanEmail);
            if (userId) deletedSet.delete(String(userId).toLowerCase());

            const resolvedRole = creds.role || 'user';
            const resolvedPosition = creds.role_position || creds.rolePosition || getDefaultRolePosition(resolvedRole);
            const rawPerms = creds.permitted_pages || creds.permittedPages;
            const revokedDefaultModules = extractRevokedDefaultModules(rawPerms);
            const perms = resolveEffectivePermittedPages(resolvedRole, rawPerms, revokedDefaultModules);

            user = {
              id: userId,
              email: creds.email,
              fullName: creds.full_name || creds.fullName || cleanEmail.split('@')[0],
              role: resolvedRole,
              rolePosition: resolvedPosition,
              siteId: creds.site_id || creds.siteId || 'site-dc',
              siteCode: creds.site_code || creds.siteCode || undefined,
              siteName: creds.site_name || creds.siteName || undefined,
              hasSetPassword: true,
              isActive: true,
              permittedPages: perms,
              revokedDefaultModules
            };
          }
        } catch (rpcEx) {
          // Fall back to the local user registry below.
        }

        if (!rpcResolved) {
          const { data: dbProf } = await supabase
            .from('profiles')
            .select('id, email, full_name, role, role_position, site_id, has_set_password, is_active, is_deleted')
            .ilike('email', cleanEmail)
            .maybeSingle();

          if (dbProf) {
            if (dbProf.is_deleted) {
              return { success: false, error: 'This account has been deleted. Please contact DC if there is an issue with login.' };
            }

            deletedSet.delete(cleanEmail);
            if (dbProf.id) deletedSet.delete(String(dbProf.id).toLowerCase());

            const { data: dbPerms } = await supabase
              .from('user_page_permissions')
              .select('page_id')
              .eq('user_id', dbProf.id);

            const resolvedRole = dbProf.role || 'user';
            const resolvedPosition = dbProf.role_position || getDefaultRolePosition(resolvedRole);
            const rawDbPerms = (dbPerms || []).map(p => p.page_id);
            const revokedDefaultModules = extractRevokedDefaultModules(rawDbPerms);
            const perms = resolveEffectivePermittedPages(resolvedRole, rawDbPerms, revokedDefaultModules);

            user = {
              id: dbProf.id,
              email: dbProf.email,
              fullName: dbProf.full_name || cleanEmail.split('@')[0],
              role: resolvedRole,
              rolePosition: resolvedPosition,
              siteId: dbProf.site_id || 'site-dc',
              hasSetPassword: true,
              isActive: true,
              permittedPages: perms,
              revokedDefaultModules
            };
          }
        }
      } catch (e) {}
    }

    // 2. Check saved_records registry if profiles query did not resolve a user
    if (!user && supabase) {
      try {
        const { data: regDoc, error: regErr } = await supabase
          .from('saved_records')
          .select('snapshot_data')
          .eq('id', 'master_users_registry')
          .maybeSingle();

        if (!regErr && regDoc) {
          const regUsers = regDoc.snapshot_data?.users || [];
          const regDeleted = (regDoc.snapshot_data?.deletedUserIds || []).map(s => String(s).toLowerCase().trim());

          const matchedFromReg = matchUserByEmail(regUsers, cleanEmail);
          if (matchedFromReg && !regDeleted.includes(cleanEmail) && !regDeleted.includes(matchedFromReg.id?.toLowerCase())) {
            deletedSet.delete(cleanEmail);
            if (matchedFromReg.id) deletedSet.delete(String(matchedFromReg.id).toLowerCase());
            const regRole = matchedFromReg.role || 'user';
            const regRevoked = Array.from(new Set([
              ...extractRevokedDefaultModules(matchedFromReg.permittedPages),
              ...(matchedFromReg.revokedDefaultModules || [])
            ]));
            user = {
              ...matchedFromReg,
              permittedPages: resolveEffectivePermittedPages(regRole, matchedFromReg.permittedPages, regRevoked),
              revokedDefaultModules: regRevoked
            };
          }
        }
      } catch (e) {}
    }

    if (!user) {
      user = matchUserByEmail((usersList || []).filter(u => !deletedSet.has(u.id?.toLowerCase()) && !deletedSet.has(u.email?.toLowerCase())), cleanEmail);
      if (!user) {
        try {
          const localUsers = JSON.parse(localStorage.getItem('mdc_users') || sessionStorage.getItem('mdc_users') || '[]');
          user = matchUserByEmail((localUsers || []).filter(u => !deletedSet.has(u.id?.toLowerCase()) && !deletedSet.has(u.email?.toLowerCase())), cleanEmail);
        } catch (e) {}
      }
      if (!user && Array.isArray(INITIAL_USERS)) {
        user = matchUserByEmail(INITIAL_USERS.filter(u => !deletedSet.has(u.id?.toLowerCase()) && !deletedSet.has(u.email?.toLowerCase())), cleanEmail);
      }
    }

    if (!user || deletedSet.has(user.id?.toLowerCase()) || deletedSet.has(user.email?.toLowerCase())) {
      return { success: false, error: 'User profile not found or has been deleted. Please contact DC if there is an issue with login.' };
    }

    const secureHash = await hashPassword(newPassword);

    const updatedUser = {
      ...user,
      hasSetPassword: true,
      passwordHash: null
    };

    // Update profiles directly in Supabase PostgreSQL (via set_initial_user_password RPC)
    if (supabase) {
      try {
        let rpcSaved = false;
        let rpcFailureMsg = null;
        try {
          const { data: rpcRes, error: rpcErr } = await supabase.rpc('set_initial_user_password', {
            p_email: cleanEmail,
            p_password: newPassword,
            p_new_password: newPassword,
            p_password_hash: secureHash
          });
          if (!rpcErr && rpcRes && (rpcRes.success === true || rpcRes === true)) {
            rpcSaved = true;
            if (rpcRes.session_token) {
              updatedUser.sessionToken = rpcRes.session_token;
            }
            if (rpcRes.site_id || rpcRes.siteId) {
              updatedUser.siteId = rpcRes.site_id || rpcRes.siteId;
            }
            if (rpcRes.site_code || rpcRes.siteCode) {
              updatedUser.siteCode = rpcRes.site_code || rpcRes.siteCode;
            }
            if (rpcRes.site_name || rpcRes.siteName) {
              updatedUser.siteName = rpcRes.site_name || rpcRes.siteName;
            }
          } else if (!rpcErr && rpcRes && rpcRes.success === false && rpcRes.error) {
            return { success: false, error: rpcRes.error };
          } else if (rpcErr) {
            rpcFailureMsg = rpcErr.message || 'Could not save password to server.';
          }
        } catch (rpcEx) {
          rpcFailureMsg = rpcEx?.message || 'Could not save password to server.';
        }

        if (!rpcSaved && supabase.isNeon) {
          return {
            success: false,
            error: rpcFailureMsg || 'Unable to save your new password to the server. Please try again.'
          };
        }

        if (!rpcSaved) {
          const passUpdateQuery = (user.id && isUUID(user.id))
            ? supabase
                .from('profiles')
                .update({
                  has_set_password: true,
                  password_hash: secureHash,
                  is_deleted: false,
                  is_active: true,
                  updated_at: new Date().toISOString()
                })
                .or(`id.eq.${user.id},email.ilike.${cleanEmail}`)
            : supabase
                .from('profiles')
                .update({
                  has_set_password: true,
                  password_hash: secureHash,
                  is_deleted: false,
                  is_active: true,
                  updated_at: new Date().toISOString()
                })
                .ilike('email', cleanEmail);

          await passUpdateQuery;
        }

        try {
          await supabase.rpc('register_or_update_auth_user', {
            p_email: cleanEmail,
            p_password: newPassword,
            p_full_name: user.fullName || cleanEmail.split('@')[0],
            p_role: user.role || 'parts_management',
            p_site_id: (user.siteId && isUUID(user.siteId)) ? user.siteId : null,
            p_role_position: user.rolePosition || null,
            p_is_active: true
          });
          await supabase.auth.signInWithPassword({
            email: cleanEmail,
            password: newPassword
          });
        } catch (authBridgeErr) {
          console.debug('Auth bridge registration note:', authBridgeErr?.message);
        }
      } catch (e) {
        console.warn('Supabase password hash profile update error:', e.message);
      }
    }

    const nextList = (usersList || []).map(u => (u.id === user.id || u.email?.toLowerCase() === cleanEmail ? updatedUser : u));
    if (!nextList.some(u => u.id === updatedUser.id || u.email?.toLowerCase() === cleanEmail)) {
      nextList.push(updatedUser);
    }

    setUsersList(nextList);
    setPendingFirstTimeUser(null);
    persistUserSession(updatedUser);
    dbStorage.setItem('mdc_current_user', updatedUser);
    setSessionAuthTimestamp(Date.now());

    // Check data ownership marker against the newly activated user
    const localDataOwner = localStorage.getItem('mdc_local_data_owner');
    const isOwnerMatch = localDataOwner && (
      localDataOwner === updatedUser.id ||
      (updatedUser.email && localDataOwner.toLowerCase() === updatedUser.email.toLowerCase())
    );

    try {
      localStorage.setItem('mdc_local_data_owner', updatedUser.id);
    } catch (e) {}

    // Ensure calculated business data persists across sessions.
    // Set currentUser first so cloud hydration runs with an authenticated user context;
    // when !isOwnerMatch, FirstLoginLoadingScreen drives the initial hydration.
    setCurrentUser(updatedUser);
    if (!isOwnerMatch) {
      setIsInitialSyncing(true);
    } else if (typeof hydrateFromSupabase === 'function') {
      hydrateFromSupabase();
    }

    try {
      localStorage.setItem('mdc_users', JSON.stringify(nextList));
      sessionStorage.setItem('mdc_users', JSON.stringify(nextList));
      dbStorage.setItem('mdc_users', nextList);
    } catch (e) {}

    if (typeof syncMasterUsersRegistry === 'function') {
      await syncMasterUsersRegistry(nextList);
    } else if (supabase) {
      try {
        const deleted = JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || '[]');
        await supabase.from('saved_records').upsert({
          id: 'master_users_registry',
          record_type: 'users_registry',
          period_label: 'Master Users Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          notes: 'Master Provisioned Accounts & Permissions Registry',
          snapshot_data: {
            users: nextList,
            deletedUserIds: deleted,
            updatedAt: new Date().toISOString()
          },
          updated_at: new Date().toISOString()
        }, { onConflict: 'id' });
      } catch (e) {}
    }

    if (supabase) {
      try {
        await supabase.auth.updateUser({ password: newPassword }).catch(() => {});
        const isIdUUID = isUUID(user.id);
        const updateQuery = isIdUUID
          ? supabase
              .from('profiles')
              .update({
                has_set_password: true,
                password_hash: secureHash,
                updated_at: new Date().toISOString()
              })
              .or(`id.eq.${user.id},email.ilike.${user.email}`)
          : supabase
              .from('profiles')
              .update({
                has_set_password: true,
                password_hash: secureHash,
                updated_at: new Date().toISOString()
              })
              .ilike('email', user.email);
        await updateQuery;
      } catch (e) {}
    }

    if (typeof broadcastCloudEvent === 'function') {
      broadcastCloudEvent('USER_REGISTRY_UPDATED', { email: cleanEmail, userId: updatedUser.id, table: 'saved_records' });
    }

    const hasDashboard = updatedUser.role === 'superadmin' || updatedUser.role === 'admin' || updatedUser.role === 'user' || updatedUser.permittedPages?.includes('dashboard');
    const initialPage = hasDashboard
      ? 'dashboard'
      : (updatedUser.role === 'site_supervisor'
          ? 'supervisor-dashboard'
          : updatedUser.role === 'parts_management'
          ? 'pmg-dashboard'
          : (updatedUser.permittedPages?.[0] || 'request-parts'));
    if (typeof setActiveTab === 'function') setActiveTab(initialPage);
    showToast(`Password successfully configured! Welcome to DC System, ${updatedUser.fullName}.`, 'success');
    return { success: true, user: updatedUser };
  };

  // 4. Sign Out
  const signOut = async () => {
    try {
      clearStoredUserSession();
      clearSessionAuthTimestamp();
      clearStaleSupabaseAuthStorage();
      await dbStorage.removeItem('mdc_current_user');
    } catch (e) {}
    try {
      if (supabase) {
        await withAuthTimeout(
          supabase.auth.signOut({ scope: 'local' }),
          2000,
          'auth.signOut'
        );
      }
    } catch (e) {}
    clearStaleSupabaseAuthStorage();
    // Do NOT wipe operational business data (forecasting, allocations, inventory snapshots) on sign out.
    // Business data must persist securely in dbStorage and LocalStorage across sessions.
    setCurrentUser(null);
    setPendingFirstTimeUser(null);
    setIsInitialSyncing(false);
    if (typeof setActiveTab === 'function') setActiveTab('dashboard');
    showToast('Signed out successfully.', 'info');
  };

  const canEdit = currentUser?.role === 'superadmin' || currentUser?.role === 'admin';
  const isReadOnly = !canEdit;

  return {
    currentUser,
    setCurrentUser,
    isInitialSyncing,
    setIsInitialSyncing,
    pendingFirstTimeUser,
    setPendingFirstTimeUser,
    canAccess,
    canEdit,
    isReadOnly,
    verifyLoginEmail,
    signInWithPassword,
    createFirstTimePassword,
    signOut
  };
}
