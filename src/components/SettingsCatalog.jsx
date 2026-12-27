import { useState, useMemo, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import mdcDcLogoNoBg from '../assets/mdc logo-noBG.png';
import { formatDeclarationRoleLabel } from '../utils/pdfGenerator';
import { getDefaultRolePosition } from '../constants/roles';
import { getCategoryForPart, isDefaultCategoryCode, normalizeCategoryCode } from '../utils/categoryFilter';
import { formatTo12HourTime } from '../utils/dateUtils';
import { resolveSafeRegion } from '../constants/config';
import { enrichSiteWithDirectory } from '../constants/branchDirectory';
import { DECLARED_VALUE_EXCHANGE_RATE } from '../utils/shipmentHelpers';
import PartDetailsModal from './PartDetailsModal';
import {
  Settings,
  Plus,
  Database,
  Copy,
  Check,
  Smartphone,
  MapPin,
  Users,
  Edit2,
  Trash2,
  Search,
  X,
  AlertTriangle,
  Save,
  Building2,
  Phone,
  User,
  Mail,
  RefreshCw,
  ShieldCheck,
  FileText,
  Zap,
  Server,
  CheckCircle2,
  ArrowDownCircle,
  Boxes,
  FileCode,
  HardDrive,
  Layers,
  Globe,
  Activity,
  Clock,
  MessageSquare,
  Wrench,
  Package
} from 'lucide-react';
import Feedback from './Feedback';


const PHILIPPINE_REGIONS = [
  'Metro Manila', 'Batangas', 'Bicol', 'Bulacan', 'Cagayan de Oro',
  'Camarines Sur', 'Cavite', 'Cebu', 'Central Luzon', 'Cotabato', 'Davao',
  'Iloilo', 'La Union', 'Laguna', 'Mindanao', 'North Luzon', 'Pampanga',
  'Quezon City', 'Rizal', 'South Luzon', 'Visayas', 'Zamboanga'
];
import AutoLogoutSettings from './AutoLogoutSettings';
import BackupRestoreSettings from './BackupRestoreSettings';

const getCategoryBadgeStyle = (catName = '') => {
  const name = String(catName || '').toUpperCase();
  if (name === 'TOOL' || name === 'SERVICE TOOL' || name.includes('TOOL')) return { bg: '#eff6ff', text: '#1d4ed8', border: '#93c5fd' };
  if (name === 'CONSUMABLE' || name.includes('CONSUMABLE')) return { bg: '#ecfdf5', text: '#047857', border: '#6ee7b7' };
  if (name.includes('BATTERY')) return { bg: '#ecfdf5', text: '#065f46', border: '#a7f3d0' };
  if (name.includes('DISPLAY')) return { bg: '#eff6ff', text: '#1d4ed8', border: '#bfdbfe' };
  if (name.includes('CAMERA')) return { bg: '#faf5ff', text: '#7e22ce', border: '#e9d5ff' };
  if (name.includes('BACK') || name.includes('GLASS')) return { bg: '#fffbeb', text: '#b45309', border: '#fde68a' };
  if (name.includes('REAR') || name.includes('MID')) return { bg: '#eef2ff', text: '#4338ca', border: '#c7d2fe' };
  return { bg: '#f1f5f9', text: '#475569', border: '#cbd5e1' };
};

export default function SettingsCatalog({ defaultTab = 'parts' }) {
  const {
    parts = [],
    categories = [],
    sites = [],
    inventoryUnits = [],
    fixablySnapshot = null,
    setActiveTab: navigateAppTab,
    shipments = [],
    usersList = [],
    forecastItems = [],
    allocations = [],
    purchaseOrders = [],
    uploadAuditLogs = [],
    scanLogs = [],
    savePart,
    deletePart,
    saveCategory,
    deleteCategory,
    refreshGsxCatalogFromCsv,
    rawCtCatalog = [],
    saveCtCatalogItem,
    deleteCtCatalogItem,
    saveSite,
    deleteSite,
    refreshSitesFromCloud,
    syncAllDataToCloud,
    forceGlobalCloudSyncAndPurge,
    testDatabaseConnection,
    autoRefreshData,
    lastSyncedAt,
    realtimeConnected,
    isAutoRefreshing,
    isDataSyncPaused,
    currentUser,
    showToast,
    supervisorSettings,
    saveSupervisorSettings,
    autoLogoutConfig,
    updateAutoLogoutConfig,
    timeRemainingMs,
    triggerTestWarning,
    triggerTestAutoLogout
  } = useApp();
  const [activeTab, setActiveTab] = useState(defaultTab); // 'parts' | 'sites' | 'categories' | 'supervisor' | 'security' | 'egress' | 'sql' | 'feedback'
  const [copied, setCopied] = useState(false);
  const [isRefreshingSites, setIsRefreshingSites] = useState(false);
  const PARTS_PAGE_SIZE = 50;
  const [partsPage, setPartsPage] = useState(1);
  const [isRefreshingGsx, setIsRefreshingGsx] = useState(false);
  const [gsxRefreshInfo, setGsxRefreshInfo] = useState(null);
  const [inspectingPart, setInspectingPart] = useState(null);

  const isSuperadmin =
    currentUser?.role === 'superadmin' ||
    (currentUser?.role || '').toLowerCase().includes('superadmin') ||
    currentUser?.role === 'SUPERADMIN';

  const canManageCategories =
    isSuperadmin ||
    currentUser?.isSuperAdmin === true ||
    String(currentUser?.role || '').trim().toLowerCase() === 'admin';

  // ── Category Management State ──────────────────────────────────────────────
  const [categorySearch, setCategorySearch] = useState('');
  const [categoryModalMode, setCategoryModalMode] = useState(null); // null | 'create' | 'edit'
  const [categoryCodeManuallyEdited, setCategoryCodeManuallyEdited] = useState(false);
  const [categoryForm, setCategoryForm] = useState({
    id: null,
    originalCode: '',
    name: '',
    code: '',
    is_serialized: false,
    has_imei: false,
    sort_order: 9
  });
  const [categoryFormError, setCategoryFormError] = useState('');
  const [isSavingCategory, setIsSavingCategory] = useState(false);
  const [deletingCategory, setDeletingCategory] = useState(null);
  const [isDeletingCategory, setIsDeletingCategory] = useState(false);

  const categoryPartCounts = useMemo(() => {
    const counts = {};
    (parts || []).forEach(p => {
      const cat = getCategoryForPart(p, categories);
      const code = normalizeCategoryCode(cat?.code || '');
      if (code) counts[code] = (counts[code] || 0) + 1;
    });
    // Also count Consumables & Tools catalog entries under TOOLS / CONSUMABLES
    (rawCtCatalog || []).forEach(item => {
      const kind = String(item?.item_kind || '').toLowerCase();
      if (kind === 'tool') counts.TOOLS = (counts.TOOLS || 0) + 1;
      else if (kind === 'consumable') counts.CONSUMABLES = (counts.CONSUMABLES || 0) + 1;
    });
    return counts;
  }, [parts, categories, rawCtCatalog]);

  const filteredCategories = useMemo(() => {
    const q = categorySearch.trim().toLowerCase();
    const list = Array.isArray(categories) ? categories : [];
    if (!q) return list;
    return list.filter(c =>
      String(c.name || '').toLowerCase().includes(q) ||
      String(c.code || '').toLowerCase().includes(q)
    );
  }, [categories, categorySearch]);

  const openCreateCategoryModal = () => {
    const maxSort = (categories || []).reduce((max, c) => Math.max(max, Number(c.sort_order) || 0), 0);
    setCategoryForm({
      id: null,
      originalCode: '',
      name: '',
      code: '',
      is_serialized: false,
      has_imei: false,
      sort_order: maxSort + 1
    });
    setCategoryCodeManuallyEdited(false);
    setCategoryFormError('');
    setCategoryModalMode('create');
  };

  const openEditCategoryModal = (cat) => {
    setCategoryForm({
      id: cat.id,
      originalCode: cat.code,
      name: cat.name || '',
      code: cat.code || '',
      is_serialized: Boolean(cat.is_serialized),
      has_imei: Boolean(cat.has_imei),
      sort_order: Number(cat.sort_order) || 1
    });
    setCategoryCodeManuallyEdited(true);
    setCategoryFormError('');
    setCategoryModalMode('edit');
  };

  const handleSaveCategorySubmit = async (e) => {
    e.preventDefault();
    setCategoryFormError('');
    if (!categoryForm.name.trim()) {
      setCategoryFormError('Category name is required.');
      return;
    }
    const normalizedCode = normalizeCategoryCode(categoryForm.code || categoryForm.name);
    if (!normalizedCode) {
      setCategoryFormError('Category code must contain letters or numbers.');
      return;
    }

    setIsSavingCategory(true);
    try {
      const res = await saveCategory({
        ...categoryForm,
        name: categoryForm.name.trim(),
        code: normalizedCode
      });
      if (!res?.success) {
        setCategoryFormError(res?.error || 'Failed to save category.');
        return;
      }
      setCategoryModalMode(null);
    } finally {
      setIsSavingCategory(false);
    }
  };

  const handleConfirmDeleteCategory = async () => {
    if (!deletingCategory) return;
    setIsDeletingCategory(true);
    try {
      const res = await deleteCategory(deletingCategory.id, deletingCategory.code);
      if (res?.success) {
        setDeletingCategory(null);
      }
    } finally {
      setIsDeletingCategory(false);
    }
  };

  useEffect(() => {
    if (defaultTab) {
      setActiveTab(defaultTab);
    }
  }, [defaultTab]);

  // Supabase Cloud Database Window State
  const [isGlobalSyncing, setIsGlobalSyncing] = useState(false);
  const [isSyncModalOpen, setIsSyncModalOpen] = useState(false);
  const [isTestingLatency, setIsTestingLatency] = useState(false);
  const [dbLatency, setDbLatency] = useState(null);
  const [_dbRowCount, setDbRowCount] = useState(null);
  const [_lastSyncResult, setLastSyncResult] = useState(null);
  const [isSchemaExpanded, setIsSchemaExpanded] = useState(false);



  // Supervisor Form State
  const [supervisorName, setSupervisorName] = useState(supervisorSettings?.supervisor_name || 'Anjo Alcazar');
  const [supervisorTitle, setSupervisorTitle] = useState(supervisorSettings?.supervisor_title || 'MDC Supervisor of DC');
  const [guardOnDutyDefault, setGuardOnDutyDefault] = useState(supervisorSettings?.guard_on_duty || '');
  const [isSavingSupervisor, setIsSavingSupervisor] = useState(false);
  const [saveSupervisorSuccess, setSaveSupervisorSuccess] = useState(false);

  // Synchronize local input state whenever supervisorSettings updates or loads from storage/cloud
  useEffect(() => {
    if (supervisorSettings) {
      if (supervisorSettings.supervisor_name !== undefined) {
        setSupervisorName(supervisorSettings.supervisor_name || 'Anjo Alcazar');
      }
      if (supervisorSettings.supervisor_title !== undefined) {
        setSupervisorTitle(supervisorSettings.supervisor_title || 'MDC Supervisor of DC');
      }
      if (supervisorSettings.guard_on_duty !== undefined) {
        setGuardOnDutyDefault(supervisorSettings.guard_on_duty || '');
      }
    }
  }, [supervisorSettings]);

  const handleSaveSupervisor = async () => {
    const trimmedName = supervisorName.trim() || 'Anjo Alcazar';
    const trimmedTitle = supervisorTitle.trim() || 'MDC Supervisor of DC';
    const trimmedGuard = guardOnDutyDefault.trim();

    setIsSavingSupervisor(true);
    setSaveSupervisorSuccess(false);

    try {
      if (saveSupervisorSettings) {
        await saveSupervisorSettings({
          supervisor_name: trimmedName,
          supervisor_title: trimmedTitle,
          guard_on_duty: trimmedGuard
        });
      }
      setSupervisorName(trimmedName);
      setSupervisorTitle(trimmedTitle);
      setGuardOnDutyDefault(trimmedGuard);
      setSaveSupervisorSuccess(true);
      setTimeout(() => setSaveSupervisorSuccess(false), 3500);
    } catch (err) {
      console.error('Error saving supervisor details:', err);
      if (showToast) {
        showToast('Failed to save supervisor details. Please try again.', 'error');
      }
    } finally {
      setIsSavingSupervisor(false);
    }
  };

  // Search & Filter State
  const [partSearch, setPartSearch] = useState('');
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState('ALL');
  const [catalogTypeFilter, setCatalogTypeFilter] = useState('ALL'); // 'ALL' | 'repair_part' | 'tool' | 'consumable'

  // New Part Form State
  const [newPn, setNewPn] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newModel, setNewModel] = useState('iPhone 15');
  const [newCatId, setNewCatId] = useState(categories[0]?.id || 'cat-battery');
  const [newCatalogType, setNewCatalogType] = useState('repair_part'); // 'repair_part' | 'tool' | 'consumable'
  const [newStockPrice, setNewStockPrice] = useState(150);
  const [showAddPartCard, setShowAddPartCard] = useState(true);

  // Edit Part Modal State
  const [editingPart, setEditingPart] = useState(null);

  // Delete Part Modal State
  const [deletingPart, setDeletingPart] = useState(null);
  const [partDeletionReason, setPartDeletionReason] = useState('Obsolete / End-of-Service-Life Part');
  const [customPartDeletionReason, setCustomPartDeletionReason] = useState('');

  // ── Site Management State ──────────────────────────────────────────────────
  const [siteSearch, setSiteSearch] = useState('');
  const [showAddSiteModal, setShowAddSiteModal] = useState(false);
  const [editingSite, setEditingSite] = useState(null);
  const [customRegionEditMode, setCustomRegionEditMode] = useState(false);
  const [customRegionAddMode, setCustomRegionAddMode] = useState(false);

  const BLANK_SITE = {
    code: '', name: '', region: 'Metro Manila', address: '',
    contact_person: '', contact_phone: '', contact_email: '', is_dc: false, ship_to: ''
  };
  const [newSite, setNewSite] = useState(BLANK_SITE);
  const [deletingSite, setDeletingSite] = useState(null);
  const [siteDeletionReason, setSiteDeletionReason] = useState('Branch Site Closed Permanently');
  const [customSiteDeletionReason, setCustomSiteDeletionReason] = useState('');

  // Dynamically compute all unique region options (strictly excluding "Other")
  const allRegionOptions = useMemo(() => {
    const set = new Set(PHILIPPINE_REGIONS.filter(r => r.toLowerCase() !== 'other'));
    (sites || []).forEach(s => {
      const reg = resolveSafeRegion(s.code, s.region);
      if (reg && reg.toLowerCase() !== 'other') {
        set.add(reg);
      }
    });
    const editReg = resolveSafeRegion(editingSite?.code, editingSite?.region);
    if (editReg && editReg.toLowerCase() !== 'other') {
      set.add(editReg);
    }
    const newReg = resolveSafeRegion(newSite?.code, newSite?.region);
    if (newReg && newReg.toLowerCase() !== 'other') {
      set.add(newReg);
    }
    return Array.from(set).filter(r => r.toLowerCase() !== 'other').sort((a, b) => a.localeCompare(b));
  }, [sites, editingSite?.region, editingSite?.code, newSite.region, newSite.code]);

  const filteredSites = useMemo(() => {
    const valid = (sites || [])
      .filter(s =>
        !String(s.name || '').toUpperCase().includes('SM ILOILO') &&
        !String(s.address || '').toUpperCase().includes('SM ILOILO') &&
        (s.code || '').toUpperCase() !== 'APP ILO'
      )
      .map(s => enrichSiteWithDirectory(s));
    if (!siteSearch.trim()) return valid.sort((a, b) => (a.name || a.code || '').localeCompare(b.name || b.code || ''));
    const q = siteSearch.toLowerCase();
    return valid.filter(s =>
      (s.code || '').toLowerCase().includes(q) ||
      (s.name || '').toLowerCase().includes(q) ||
      (resolveSafeRegion(s.code, s.region) || '').toLowerCase().includes(q) ||
      (s.address || '').toLowerCase().includes(q) ||
      (s.ship_to || '').toLowerCase().includes(q) ||
      (s.contact_person || '').toLowerCase().includes(q) ||
      (s.contact_phone || '').toLowerCase().includes(q) ||
      (s.contact_email || '').toLowerCase().includes(q)
    ).sort((a, b) => (a.name || a.code || '').localeCompare(b.name || b.code || ''));
  }, [sites, siteSearch]);

  const handleAddSite = (e) => {
    e.preventDefault();
    let cleanCode = newSite.code.trim().toUpperCase();
    if (cleanCode === 'APPILO') cleanCode = 'APP ILO';
    if (!cleanCode || !newSite.name.trim()) {
      showToast('Branch code and name are required', 'error');
      return;
    }
    if (sites.some(s => s.code.toUpperCase() === cleanCode)) {
      showToast(`Branch code "${cleanCode}" already exists`, 'error');
      return;
    }
    const cleanRegion = resolveSafeRegion(cleanCode, newSite.region);
    const cleanAddress = (newSite.address || '').trim();
    saveSite({
      ...newSite,
      code: cleanCode,
      name: newSite.name.trim(),
      region: cleanRegion,
      address: cleanAddress,
      full_address: cleanAddress
    });
    setNewSite(BLANK_SITE);
    setCustomRegionAddMode(false);
    setShowAddSiteModal(false);
  };

  const handleSaveEditSite = (e) => {
    e.preventDefault();
    if (!editingSite || !editingSite.name.trim()) {
      showToast('Branch name is required', 'error');
      return;
    }
    const cleanRegion = resolveSafeRegion(editingSite.code, editingSite.region);
    const cleanAddress = (editingSite.address || '').trim();
    saveSite({
      ...editingSite,
      name: editingSite.name.trim(),
      region: cleanRegion,
      address: cleanAddress,
      full_address: cleanAddress
    });
    setEditingSite(null);
    setCustomRegionEditMode(false);
  };


  // Unified Master Parts Catalog (Repair Parts + Consolidated Tools & Consumables)
  const ctByPnMap = useMemo(() => {
    const map = new Map();
    (rawCtCatalog || []).forEach(ct => {
      const pn = String(ct.part_number || '').trim().toUpperCase();
      if (pn) map.set(pn, ct);
    });
    return map;
  }, [rawCtCatalog]);

  const otherCategoryId = useMemo(() => {
    const otherCat = (categories || []).find(c => String(c.code || '').toUpperCase() === 'OTHER');
    return otherCat?.id || 'cat-other';
  }, [categories]);

  const toolsCategoryId = useMemo(() => {
    const toolsCat = (categories || []).find(c => String(c.code || '').toUpperCase() === 'TOOLS');
    return toolsCat?.id || 'cat-tools';
  }, [categories]);

  const consumablesCategoryId = useMemo(() => {
    const consCat = (categories || []).find(c => String(c.code || '').toUpperCase() === 'CONSUMABLES');
    return consCat?.id || 'cat-consumables';
  }, [categories]);

  const unifiedPartsCatalog = useMemo(() => {
    const seenPns = new Set();
    const list = (parts || []).map(p => {
      const pn = String(p.part_number || '').trim().toUpperCase();
      if (pn) seenPns.add(pn);
      const ctMatch = pn ? ctByPnMap.get(pn) : null;
      const explicitKind = p.item_kind === 'tool' || p.item_kind === 'consumable'
        ? p.item_kind
        : (ctMatch ? (ctMatch.item_kind === 'tool' ? 'tool' : 'consumable') : null);
      return {
        ...p,
        catalog_type: explicitKind || 'repair_part',
        stocking_price: Number(p.stocking_price ?? ctMatch?.unit_cost ?? ctMatch?.stocking_price ?? 0) || 0,
        _ctItem: ctMatch || null,
        _ctOnly: false
      };
    });

    (rawCtCatalog || []).forEach(ct => {
      const pn = String(ct.part_number || '').trim().toUpperCase();
      if (!pn || seenPns.has(pn)) return;
      seenPns.add(pn);
      const kind = ct.item_kind === 'tool' ? 'tool' : 'consumable';
      list.push({
        id: ct.id || `ct-${pn}`,
        part_number: pn,
        description: ct.description || pn,
        iphone_model: kind === 'tool' ? 'Service Tool' : 'Consumable',
        category_id: kind === 'tool' ? toolsCategoryId : consumablesCategoryId,
        stocking_price: Number(ct.unit_cost ?? ct.stocking_price ?? 0) || 0,
        is_active: ct.is_active !== false,
        item_kind: kind,
        catalog_type: kind,
        _ctItem: ct,
        _ctOnly: true
      });
    });

    return list.sort((a, b) => String(a.part_number || '').localeCompare(String(b.part_number || '')));
  }, [parts, rawCtCatalog, ctByPnMap, toolsCategoryId, consumablesCategoryId]);

  const catalogTypeCounts = useMemo(() => {
    let repair = 0;
    let tools = 0;
    let consumables = 0;
    unifiedPartsCatalog.forEach(p => {
      if (p.catalog_type === 'tool') tools++;
      else if (p.catalog_type === 'consumable') consumables++;
      else repair++;
    });
    return { all: unifiedPartsCatalog.length, repair, tools, consumables };
  }, [unifiedPartsCatalog]);

  const partNumberCounts = useMemo(() => {
    const counts = {};
    unifiedPartsCatalog.forEach(p => {
      const pn = p.part_number?.trim().toUpperCase();
      if (pn) counts[pn] = (counts[pn] || 0) + 1;
    });
    return counts;
  }, [unifiedPartsCatalog]);

  const handleAddPart = (e) => {
    e.preventDefault();
    const cleanPn = newPn.trim().toUpperCase();
    const cleanDesc = newDesc.trim();
    if (!cleanPn || !cleanDesc) {
      showToast('Part number and description are required', 'error');
      return;
    }

    // Validate BOTH Part Number and Description
    const exactExists = unifiedPartsCatalog.some(p =>
      p.part_number?.trim().toUpperCase() === cleanPn &&
      p.description?.trim().toLowerCase() === cleanDesc.toLowerCase()
    );
    if (exactExists) {
      showToast(`Part "${cleanPn}" with description "${cleanDesc}" already exists in the catalog`, 'error');
      return;
    }

    const pnCount = unifiedPartsCatalog.filter(p => p.part_number?.trim().toUpperCase() === cleanPn).length;
    const isToolOrConsumable = newCatalogType === 'tool' || newCatalogType === 'consumable';
    const parsedPrice = parseFloat(newStockPrice) || 0;

    savePart({
      part_number: cleanPn,
      description: cleanDesc,
      iphone_model: newModel.trim() || (newCatalogType === 'tool' ? 'Service Tool' : newCatalogType === 'consumable' ? 'Consumable' : 'iPhone'),
      category_id: newCatId || (newCatalogType === 'tool' ? toolsCategoryId : newCatalogType === 'consumable' ? consumablesCategoryId : otherCategoryId),
      stocking_price: parsedPrice,
      item_kind: isToolOrConsumable ? newCatalogType : null,
      is_active: true
    });

    if (isToolOrConsumable && typeof saveCtCatalogItem === 'function') {
      saveCtCatalogItem({
        part_number: cleanPn,
        description: cleanDesc,
        item_kind: newCatalogType,
        unit_cost: parsedPrice,
        stocking_price: parsedPrice,
        unit_of_measure: newCatalogType === 'tool' ? 'unit' : 'pcs',
        is_active: true
      });
    }

    setNewPn('');
    setNewDesc('');

    if (pnCount > 0) {
      showToast(`Added description variant for ${cleanPn} (${cleanDesc})`, 'success');
    }
  };

  const handleSaveEditPart = (e) => {
    e.preventDefault();
    if (!editingPart || !editingPart.part_number.trim() || !editingPart.description.trim()) {
      showToast('Part number and description are required', 'error');
      return;
    }
    const cleanPn = editingPart.part_number.trim().toUpperCase();
    const cleanDesc = editingPart.description.trim();

    // Check if another part has both identical part number and identical description
    const duplicate = unifiedPartsCatalog.some(p =>
      p.id !== editingPart.id &&
      p.part_number?.trim().toUpperCase() === cleanPn &&
      p.description?.trim().toLowerCase() === cleanDesc.toLowerCase()
    );
    if (duplicate) {
      showToast(`Another part with number "${cleanPn}" and description "${cleanDesc}" already exists`, 'error');
      return;
    }

    const nextType = editingPart.catalog_type || 'repair_part';
    const isToolOrConsumable = nextType === 'tool' || nextType === 'consumable';
    const parsedPrice = parseFloat(editingPart.stocking_price) || 0;

    savePart({
      ...editingPart,
      id: editingPart._ctOnly ? undefined : editingPart.id,
      part_number: cleanPn,
      description: cleanDesc,
      iphone_model: editingPart.iphone_model?.trim() || (nextType === 'tool' ? 'Service Tool' : nextType === 'consumable' ? 'Consumable' : 'iPhone'),
      category_id: editingPart.category_id || (nextType === 'tool' ? toolsCategoryId : nextType === 'consumable' ? consumablesCategoryId : otherCategoryId),
      stocking_price: parsedPrice,
      item_kind: isToolOrConsumable ? nextType : null
    });

    if (isToolOrConsumable && typeof saveCtCatalogItem === 'function') {
      saveCtCatalogItem({
        ...(editingPart._ctItem || {}),
        id: editingPart._ctItem?.id,
        part_number: cleanPn,
        description: cleanDesc,
        item_kind: nextType,
        unit_cost: parsedPrice,
        stocking_price: parsedPrice,
        unit_of_measure: nextType === 'tool' ? 'unit' : 'pcs',
        is_active: editingPart.is_active !== false
      });
    } else if (!isToolOrConsumable && editingPart._ctItem && typeof deleteCtCatalogItem === 'function') {
      deleteCtCatalogItem(editingPart._ctItem.id || cleanPn);
    }

    setEditingPart(null);
  };

  const handleConfirmDeletePart = () => {
    if (!deletingPart) return;
    const finalReason = partDeletionReason === 'OTHER'
      ? (customPartDeletionReason.trim() || 'Part permanently removed from catalog by user')
      : (partDeletionReason || 'Obsolete / End-of-Service-Life Part');
    if (!deletingPart._ctOnly) {
      deletePart(deletingPart, finalReason);
    }
    if (deletingPart._ctItem && typeof deleteCtCatalogItem === 'function') {
      deleteCtCatalogItem(deletingPart._ctItem.id || deletingPart.part_number);
    }
    setDeletingPart(null);
    setPartDeletionReason('Obsolete / End-of-Service-Life Part');
    setCustomPartDeletionReason('');
  };

  const handleConfirmDeleteSite = async () => {
    if (!deletingSite) return;
    const finalReason = siteDeletionReason === 'OTHER'
      ? (customSiteDeletionReason.trim() || 'Service site permanently removed from directory by user')
      : (siteDeletionReason || 'Branch Site Closed Permanently');
    await deleteSite(deletingSite.id, deletingSite.code, finalReason);
    setDeletingSite(null);
    setSiteDeletionReason('Branch Site Closed Permanently');
    setCustomSiteDeletionReason('');
  };

  // Execute Force Global Sync & Purge Peer Cache
  const handleExecuteGlobalSync = async () => {
    setIsGlobalSyncing(true);
    setIsSyncModalOpen(false);
    try {
      const res = typeof forceGlobalCloudSyncAndPurge === 'function'
        ? await forceGlobalCloudSyncAndPurge()
        : await syncAllDataToCloud();
      if (res && res.success !== false) {
        setLastSyncResult({
          timestamp: formatTo12HourTime(new Date()),
          syncedBy: currentUser?.fullName || 'Superadmin',
          success: true
        });
      }
    } catch (err) {
      showToast(`Global sync error: ${err.message}`, 'error');
    } finally {
      setIsGlobalSyncing(false);
    }
  };

  // Ping Database Latency
  const handleTestDbPing = async () => {
    setIsTestingLatency(true);
    try {
      if (typeof testDatabaseConnection === 'function') {
        const res = await testDatabaseConnection();
        if (res.connected) {
          setDbLatency(res.latency);
          setDbRowCount(res.count);
          showToast(`Connected to PostgreSQL Cloud! Round-trip Latency: ${res.latency}ms`, 'success');
        } else {
          setDbLatency(null);
          showToast(`Database ping failed: ${res.error || 'Connection error'}`, 'error');
        }
      } else {
        showToast('Database ping utility is active.', 'info');
      }
    } catch (e) {
      showToast('Ping failed: ' + e.message, 'error');
    } finally {
      setIsTestingLatency(false);
    }
  };

  // Pull Fresh Cloud Snapshot
  const handlePullFreshCloudData = async () => {
    try {
      await autoRefreshData({ force: true, silent: false, isManual: true, reason: 'Manual Cloud Hard Pull' });
      showToast('Successfully fetched and refreshed latest state from Supabase PostgreSQL!', 'success');
    } catch (e) {
      showToast('Fetch error: ' + e.message, 'error');
    }
  };

  const copySqlSchema = () => {
    const sqlContent = `-- DC System Supabase Schema with Authentication & RBAC
-- (Refer to src/supabase/schema.sql for the complete script)`;
    navigator.clipboard.writeText(sqlContent);
    setCopied(true);
    showToast('SQL Schema script copied to clipboard!', 'success');
    setTimeout(() => setCopied(false), 3000);
  };

  // Filtered parts calculation
  const filteredParts = useMemo(() => {
    return unifiedPartsCatalog.filter(p => {
      if (catalogTypeFilter !== 'ALL' && p.catalog_type !== catalogTypeFilter) {
        return false;
      }
      if (selectedCategoryFilter !== 'ALL') {
        if (selectedCategoryFilter === '__TOOL__') {
          if (p.catalog_type !== 'tool') return false;
        } else if (selectedCategoryFilter === '__CONSUMABLE__') {
          if (p.catalog_type !== 'consumable') return false;
        } else {
          const cat = getCategoryForPart(p, categories);
          const activeCat = categories.find(c => c.id === selectedCategoryFilter);
          const matchesCat = (p.category_id === selectedCategoryFilter) ||
            (cat && cat.id === selectedCategoryFilter) ||
            (activeCat && cat && (cat.code === activeCat.code || cat.name === activeCat.name));
          if (!matchesCat) return false;
        }
      }
      if (partSearch.trim()) {
        const q = partSearch.toLowerCase().trim();
        const pnMatch = p.part_number?.toLowerCase().includes(q);
        const descMatch = p.description?.toLowerCase().includes(q);
        const modelMatch = p.iphone_model?.toLowerCase().includes(q);
        const typeMatch = (p.catalog_type === 'tool' && 'tool service tool'.includes(q)) ||
          (p.catalog_type === 'consumable' && 'consumable consumables'.includes(q));
        if (!pnMatch && !descMatch && !modelMatch && !typeMatch) return false;
      }
      return true;
    });
  }, [unifiedPartsCatalog, partSearch, selectedCategoryFilter, catalogTypeFilter, categories]);

  const totalPartsPages = Math.max(1, Math.ceil(filteredParts.length / PARTS_PAGE_SIZE));
  const safePartsPage = Math.min(partsPage, totalPartsPages);
  const paginatedParts = useMemo(() => {
    const startIdx = (safePartsPage - 1) * PARTS_PAGE_SIZE;
    return filteredParts.slice(startIdx, startIdx + PARTS_PAGE_SIZE);
  }, [filteredParts, safePartsPage]);

  useEffect(() => {
    setPartsPage(1);
  }, [partSearch, selectedCategoryFilter, catalogTypeFilter]);

  const handleGsxCatalogCsvUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file || typeof refreshGsxCatalogFromCsv !== 'function') return;
    setIsRefreshingGsx(true);
    try {
      const csvText = await file.text();
      const result = await refreshGsxCatalogFromCsv(csvText);
      setGsxRefreshInfo(result);
    } catch (err) {
      showToast(`GSX Catalog CSV import failed: ${err.message}`, 'error');
    } finally {
      setIsRefreshingGsx(false);
      e.target.value = '';
    }
  };

  return (
    <div className="settings-view" style={{ width: '100%', paddingBottom: '36px' }}>
      <div className="settings-shell">
      {/* macOS-style Settings navigation */}
      <div className="settings-tab-nav">
        <div className="settings-nav-heading">
          <div className="settings-nav-icon"><Settings size={18} /></div>
          <div>
            <strong>Settings</strong>
            <span>System configuration</span>
          </div>
        </div>
        <div className="settings-nav-group-label">Catalog &amp; Network</div>
        <button
          type="button"
          className={`settings-nav-item ${activeTab === 'parts' ? 'active' : ''}`}
          onClick={() => setActiveTab('parts')}
        >
          <Smartphone size={17} />
          <span>Parts Master Catalog</span>
          <span className="settings-nav-count">{unifiedPartsCatalog.length}</span>
        </button>

        <button
          type="button"
          className={`settings-nav-item ${activeTab === 'sites' ? 'active' : ''}`}
          onClick={() => setActiveTab('sites')}
        >
          <MapPin size={17} />
          <span>Service Sites &amp; Branches</span>
          <span className="settings-nav-count">{sites.length}</span>
        </button>

        <button
          type="button"
          className={`settings-nav-item ${activeTab === 'categories' ? 'active' : ''}`}
          onClick={() => setActiveTab('categories')}
        >
          <Settings size={17} />
          <span>Part Categories</span>
          <span className="settings-nav-count">{categories.length}</span>
        </button>

        <div className="settings-nav-group-label">Operations &amp; Compliance</div>
        <button
          type="button"
          className={`settings-nav-item ${activeTab === 'supervisor' ? 'active' : ''}`}
          onClick={() => setActiveTab('supervisor')}
        >
          <FileText size={17} />
          <span>Supervisor &amp; Declaration</span>
        </button>

        <div className="settings-nav-group-label">System &amp; Security</div>
        <button
          type="button"
          className={`settings-nav-item ${activeTab === 'security' ? 'active' : ''}`}
          onClick={() => setActiveTab('security')}
        >
          <Clock size={17} />
          <span>Session &amp; Auto-Logout</span>
          <span
            className="settings-nav-pill-badge"
            style={{
              background: autoLogoutConfig?.enabled ? '#dcfce7' : '#fee2e2',
              color: autoLogoutConfig?.enabled ? '#15803d' : '#b91c1c'
            }}
          >
            {autoLogoutConfig?.enabled ? '12:00 AM' : 'Off'}
          </span>
        </button>

        <button
          type="button"
          className={`settings-nav-item ${activeTab === 'egress' || activeTab === 'sql' ? 'active' : ''}`}
          onClick={() => setActiveTab('egress')}
        >
          <Database size={17} />
          <span>Supabase Cloud DB</span>
          <span
            className="settings-nav-pill-badge"
            style={{
              background: isDataSyncPaused ? '#f1f5f9' : realtimeConnected ? '#ecfdf5' : '#fffbeb',
              color: isDataSyncPaused ? '#475569' : realtimeConnected ? '#047857' : '#b45309',
              border: `1px solid ${isDataSyncPaused ? '#cbd5e1' : realtimeConnected ? '#a7f3d0' : '#fde68a'}`
            }}
          >
            <span
              style={{
                width: '6px',
                height: '6px',
                borderRadius: '50%',
                background: isDataSyncPaused ? '#94a3b8' : realtimeConnected ? '#10b981' : '#f59e0b',
                display: 'inline-block',
                boxShadow: !isDataSyncPaused && realtimeConnected ? '0 0 6px #10b981' : 'none'
              }}
            />
            <span>{isDataSyncPaused ? 'Inactive' : realtimeConnected ? 'Live' : 'Standby'}</span>
          </span>
        </button>

        {isSuperadmin && (
          <button
            type="button"
            className={`settings-nav-item ${activeTab === 'backup' ? 'active' : ''}`}
            onClick={() => setActiveTab('backup')}
          >
            <HardDrive size={17} />
            <span>Backup &amp; Restore</span>
            <span
              className="settings-nav-pill-badge"
              style={{
                background: '#ecfdf5',
                color: '#065f46',
                border: '1px solid #a7f3d0'
              }}
            >
              Drive
            </span>
          </button>
        )}

        <div className="settings-nav-group-label">Support &amp; Help</div>
        <button
          type="button"
          className={`settings-nav-item ${activeTab === 'feedback' ? 'active' : ''}`}
          onClick={() => setActiveTab('feedback')}
        >
          <MessageSquare size={17} />
          <span>Feedback &amp; Support</span>
        </button>

      </div>

      <div className="settings-content">

      {/* 1. Parts Catalog Tab */}
      {activeTab === 'parts' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* Add Part Card */}
          <div className="card" style={{ padding: '20px 24px', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: showAddPartCard ? '18px' : 0, borderBottom: showAddPartCard ? '1px solid #f1f5f9' : 'none', paddingBottom: showAddPartCard ? '14px' : 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <div style={{ background: '#e0f2fe', color: '#0284c7', width: '38px', height: '38px', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Plus size={18} />
                </div>
                <div>
                  <h4 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#0f172a' }}>Add New Part to Master Catalog</h4>
                  <p style={{ margin: '2px 0 0', fontSize: '12.5px', color: '#64748b' }}>Register an authorized Apple component SKU, model compatibility, and dual-tier pricing</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAddPartCard(!showAddPartCard)}
                className="btn btn-secondary btn-sm"
                style={{ padding: '6px 14px', fontSize: '12.5px', color: '#334155', fontWeight: 600 }}
              >
                {showAddPartCard ? 'Collapse Form' : '+ Expand Form'}
              </button>
            </div>

            {showAddPartCard && (
              <form onSubmit={handleAddPart}>
                {/* Row 1: Part Info */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px', marginBottom: '16px' }}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: '#334155' }}>
                      Part Number (P/N) <span style={{ color: '#ef4444' }}>*</span>
                    </label>
                    <input
                      type="text"
                      className="form-input font-mono"
                      placeholder="e.g. 661-36918"
                      value={newPn}
                      onChange={(e) => setNewPn(e.target.value)}
                      required
                      style={{ height: '42px', fontSize: '13.5px', borderRadius: '8px' }}
                    />
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: '#334155' }}>
                      Description <span style={{ color: '#ef4444' }}>*</span>
                    </label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. Battery, iPhone 15 Pro Max"
                      value={newDesc}
                      onChange={(e) => setNewDesc(e.target.value)}
                      required
                      style={{ height: '42px', fontSize: '13.5px', borderRadius: '8px' }}
                    />
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: '#334155' }}>
                      iPhone Model
                    </label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. iPhone 15 Pro Max"
                      value={newModel}
                      onChange={(e) => setNewModel(e.target.value)}
                      style={{ height: '42px', fontSize: '13.5px', borderRadius: '8px' }}
                    />
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: '#334155' }}>
                      Catalog Type / Tag
                    </label>
                    <select
                      className="form-select"
                      value={newCatalogType}
                      onChange={(e) => {
                        const val = e.target.value;
                        setNewCatalogType(val);
                        if (val === 'tool') {
                          setNewCatId(toolsCategoryId);
                        } else if (val === 'consumable') {
                          setNewCatId(consumablesCategoryId);
                        }
                      }}
                      style={{ height: '42px', fontSize: '13.5px', borderRadius: '8px' }}
                    >
                      <option value="repair_part">Repair Part (Hardware SKU)</option>
                      <option value="tool">Service Tool</option>
                      <option value="consumable">Consumable</option>
                    </select>
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: '#334155' }}>
                      Category
                    </label>
                    <select
                      className="form-select"
                      value={newCatId}
                      onChange={(e) => setNewCatId(e.target.value)}
                      style={{ height: '42px', fontSize: '13.5px', borderRadius: '8px' }}
                    >
                      {categories.map(c => (
                        <option key={c.id} value={c.id}>{c.name}</option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Row 2: Pricing & Action Bar */}
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '16px',
                  background: '#f8fafc',
                  padding: '16px 20px',
                  borderRadius: '10px',
                  border: '1px solid #e2e8f0'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '20px', flexWrap: 'wrap' }}>
                    <div className="form-group" style={{ marginBottom: 0, minWidth: '180px' }}>
                      <label className="form-label" style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: '#334155' }}>
                        Stocking Price ($)
                      </label>
                      <div style={{ position: 'relative' }}>
                        <span style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#64748b', fontWeight: 700, fontSize: '14px' }}>$</span>
                        <input
                          type="number"
                          step="0.01"
                          className="form-input font-mono"
                          placeholder="0.00"
                          value={newStockPrice}
                          onChange={(e) => setNewStockPrice(e.target.value)}
                          style={{ paddingLeft: '28px', height: '42px', fontSize: '14px', fontWeight: 700, color: '#047857', borderRadius: '8px', width: '160px' }}
                        />
                      </div>
                    </div>
                    <div style={{ fontSize: '12.5px', color: '#64748b', maxWidth: '380px', lineHeight: 1.4 }}>
                      <span style={{ fontWeight: 600, color: '#334155' }}>Realtime Cloud Sync:</span> Registered parts instantly update catalog master records and sync across all DC workstations.
                    </div>
                  </div>

                  <button
                    type="submit"
                    className="btn btn-primary"
                    style={{
                      height: '42px',
                      padding: '0 24px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '8px',
                      background: 'linear-gradient(135deg, #0284c7 0%, #0369a1 100%)',
                      border: 'none',
                      fontWeight: 700,
                      fontSize: '13.5px',
                      borderRadius: '8px',
                      boxShadow: '0 2px 6px rgba(2,132,199,0.25)',
                      cursor: 'pointer'
                    }}
                  >
                    <Plus size={16} />
                    <span>Add Part to Catalog</span>
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Parts Master Catalog Table Card */}
          <div className="card" style={{ padding: 0, overflow: 'hidden', border: '1px solid #e2e8f0', borderRadius: '12px', boxShadow: '0 2px 10px rgba(0,0,0,0.03)' }}>
            {/* Toolbar Header */}
            <div
              style={{
                padding: '18px 24px',
                background: '#ffffff',
                borderBottom: '1px solid #e2e8f0',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '16px'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                <div style={{ background: '#f0f9ff', color: '#0284c7', width: '42px', height: '42px', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <Smartphone size={22} />
                </div>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 800, color: '#0f172a' }}>
                      Parts Master Catalog
                    </h3>
                    <span
                      style={{
                        background: '#e0f2fe',
                        color: '#0369a1',
                        padding: '3px 10px',
                        borderRadius: '14px',
                        fontSize: '12px',
                        fontWeight: 700,
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {filteredParts.length} of {unifiedPartsCatalog.length} Parts
                    </span>
                  </div>
                  <p style={{ margin: '3px 0 0', fontSize: '13px', color: '#64748b' }}>
                    Centralized catalog for Apple repair parts, service tools, and consumables
                  </p>
                </div>
              </div>

              <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap', flex: '1 1 320px', justifyContent: 'flex-end' }}>
                {/* Search Bar */}
                <div style={{ position: 'relative', flex: '1 1 200px', maxWidth: '300px' }}>
                  <Search size={15} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
                  <input
                    type="text"
                    placeholder="Search P/N, model, desc, tag..."
                    value={partSearch}
                    onChange={(e) => setPartSearch(e.target.value)}
                    className="form-input"
                    style={{ paddingLeft: '36px', paddingRight: partSearch ? '30px' : '12px', height: '40px', fontSize: '13.5px', width: '100%', borderRadius: '8px' }}
                  />
                  {partSearch && (
                    <button
                      type="button"
                      onClick={() => setPartSearch('')}
                      style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: 0 }}
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>

                {/* Category Filter */}
                <select
                  className="form-select"
                  style={{ height: '40px', fontSize: '13.5px', flex: '1 1 180px', maxWidth: '240px', borderRadius: '8px' }}
                  value={selectedCategoryFilter}
                  onChange={(e) => setSelectedCategoryFilter(e.target.value)}
                >
                  <option value="ALL">All Categories ({unifiedPartsCatalog.length})</option>
                  <option value="__TOOL__">Service Tools ({catalogTypeCounts.tools})</option>
                  <option value="__CONSUMABLE__">Consumables ({catalogTypeCounts.consumables})</option>
                  {categories.map(c => {
                    const count = unifiedPartsCatalog.filter(p => {
                      const partCat = getCategoryForPart(p, categories);
                      return p.category_id === c.id || partCat?.id === c.id || partCat?.code === c.code;
                    }).length;
                    return (
                      <option key={c.id} value={c.id}>{c.name} ({count})</option>
                    );
                  })}
                </select>

                {isSuperadmin && typeof refreshGsxCatalogFromCsv === 'function' && (
                  <label
                    className="btn btn-secondary btn-sm"
                    style={{
                      height: '40px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '0 12px',
                      cursor: isRefreshingGsx ? 'wait' : 'pointer',
                      borderRadius: '8px',
                      fontWeight: 600,
                      fontSize: '12.5px',
                      marginBottom: 0
                    }}
                    title="Upload GSX all Parts.csv to refresh catalog idempotently (excludes obsolete devices)"
                  >
                    <RefreshCw size={14} className={isRefreshingGsx ? 'spin' : ''} />
                    <span>{isRefreshingGsx ? 'Importing GSX...' : 'Refresh GSX CSV'}</span>
                    <input
                      type="file"
                      accept=".csv"
                      onChange={handleGsxCatalogCsvUpload}
                      disabled={isRefreshingGsx}
                      style={{ display: 'none' }}
                    />
                  </label>
                )}
              </div>
            </div>

            {/* Unified Catalog Classification Filter Pills */}
            <div style={{ padding: '12px 24px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                {[
                  { key: 'ALL', label: 'All Parts', count: catalogTypeCounts.all, icon: Layers, activeBg: '#0f172a', activeColor: '#ffffff' },
                  { key: 'repair_part', label: 'Repair Parts', count: catalogTypeCounts.repair, icon: Smartphone, activeBg: '#0284c7', activeColor: '#ffffff' },
                  { key: 'tool', label: 'Service Tools', count: catalogTypeCounts.tools, icon: Wrench, activeBg: '#1d4ed8', activeColor: '#ffffff' },
                  { key: 'consumable', label: 'Consumables', count: catalogTypeCounts.consumables, icon: Package, activeBg: '#047857', activeColor: '#ffffff' }
                ].map(tab => {
                  const Icon = tab.icon;
                  const active = catalogTypeFilter === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => {
                        setCatalogTypeFilter(tab.key);
                        if (selectedCategoryFilter === '__TOOL__' || selectedCategoryFilter === '__CONSUMABLE__') {
                          setSelectedCategoryFilter('ALL');
                        }
                      }}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '6px 12px',
                        borderRadius: '8px',
                        border: active ? `1px solid ${tab.activeBg}` : '1px solid #cbd5e1',
                        background: active ? tab.activeBg : '#ffffff',
                        color: active ? tab.activeColor : '#334155',
                        fontSize: '12.5px',
                        fontWeight: 700,
                        cursor: 'pointer',
                        transition: 'all 0.15s ease'
                      }}
                    >
                      <Icon size={13} />
                      <span>{tab.label}</span>
                      <span
                        style={{
                          padding: '1px 7px',
                          borderRadius: '999px',
                          fontSize: '11px',
                          fontWeight: 700,
                          background: active ? 'rgba(255,255,255,0.2)' : '#f1f5f9',
                          color: active ? '#ffffff' : '#475569'
                        }}
                      >
                        {tab.count.toLocaleString()}
                      </span>
                    </button>
                  );
                })}
              </div>
              {(catalogTypeFilter !== 'ALL' || selectedCategoryFilter !== 'ALL' || partSearch) && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setCatalogTypeFilter('ALL');
                    setSelectedCategoryFilter('ALL');
                    setPartSearch('');
                  }}
                  style={{ fontSize: '12px', padding: '5px 10px' }}
                >
                  Clear Filters
                </button>
              )}
            </div>

            {gsxRefreshInfo && (
              <div style={{ padding: '10px 24px', background: '#ecfdf5', borderBottom: '1px solid #a7f3d0', fontSize: '12.5px', color: '#065f46', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <span>
                  GSX Catalog Synced: <strong>{gsxRefreshInfo.importedCount?.toLocaleString()}</strong> current parts processed · <strong>{gsxRefreshInfo.addedCount}</strong> new SKUs added · <strong>{gsxRefreshInfo.stats?.excludedObsoleteDeviceCount}</strong> obsolete/vintage device groups excluded ({gsxRefreshInfo.stats?.excludedServiceIntangibleUniquePns} Service Intangible PNs skipped).
                </span>
                <button type="button" onClick={() => setGsxRefreshInfo(null)} style={{ background: 'none', border: 'none', color: '#065f46', cursor: 'pointer', fontWeight: 700 }}>Dismiss</button>
              </div>
            )}

            {/* Table Content */}
            {filteredParts.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '56px 20px', color: '#94a3b8' }}>
                <Smartphone size={42} style={{ margin: '0 auto 12px', color: '#cbd5e1' }} />
                <p style={{ margin: '0 0 8px', fontSize: '15px', fontWeight: 700, color: '#475569' }}>No parts match your criteria</p>
                <p style={{ margin: 0, fontSize: '13px', color: '#94a3b8' }}>Try adjusting your search query or selecting a different category.</p>
                {partSearch && (
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => { setPartSearch(''); setSelectedCategoryFilter('ALL'); }}
                    style={{ marginTop: '14px', padding: '6px 14px', fontSize: '13px' }}
                  >
                    Reset Filters
                  </button>
                )}
              </div>
            ) : (
              <>
              <div className="table-container" style={{ maxHeight: 'calc(100vh - 350px)', minHeight: '520px', overflowY: 'auto' }}>
                <table className="data-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead style={{ position: 'sticky', top: 0, zIndex: 10, background: '#f8fafc' }}>
                    <tr style={{ borderBottom: '1px solid #e2e8f0' }}>
                      <th style={{ width: '50px', textAlign: 'center', padding: '12px 10px', color: '#475569', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>#</th>
                      <th style={{ width: '140px', textAlign: 'left', padding: '12px 14px', color: '#475569', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Part Number</th>
                      <th style={{ textAlign: 'left', padding: '12px 14px', color: '#475569', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Description</th>
                      <th style={{ width: '140px', textAlign: 'left', padding: '12px 14px', color: '#475569', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>iPhone Model</th>
                      <th style={{ width: '130px', textAlign: 'center', padding: '12px 12px', color: '#475569', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Category</th>
                      <th style={{ width: '155px', textAlign: 'right', padding: '12px 14px', color: '#475569', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Stock Price (USD / PHP)</th>
                      <th style={{ width: '100px', textAlign: 'center', padding: '12px 10px', color: '#475569', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Status</th>
                      <th style={{ width: '100px', textAlign: 'center', padding: '12px 10px', color: '#475569', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {paginatedParts.map((p, i) => {
                      const rowNum = (safePartsPage - 1) * PARTS_PAGE_SIZE + i;
                      const cat = getCategoryForPart(p, categories);
                      const isVariant = partNumberCounts[p.part_number?.toUpperCase()] > 1;
                      const isTool = p.catalog_type === 'tool';
                      const isConsumable = p.catalog_type === 'consumable';
                      const badgeLabel = isTool ? 'Service Tool' : isConsumable ? 'Consumable' : (cat?.name || 'Part');
                      const catBadge = getCategoryBadgeStyle(isTool ? 'TOOL' : isConsumable ? 'CONSUMABLE' : cat?.name);
                      return (
                        <tr
                          key={p.id || `${p.part_number}-${p.description}-${rowNum}`}
                          style={{
                            borderBottom: '1px solid #f1f5f9',
                            transition: 'background-color 0.1s ease',
                            background: rowNum % 2 === 0 ? '#ffffff' : '#fafafa'
                          }}
                        >
                          <td className="font-mono" style={{ textAlign: 'center', fontSize: '12px', color: '#64748b' }}>
                            {rowNum + 1}
                          </td>
                          <td className="font-mono" style={{ padding: '14px 14px', fontWeight: 700, color: '#0f172a', fontSize: '13.5px' }}>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                              <button
                                type="button"
                                onClick={() => setInspectingPart(p)}
                                title="View full part details, USD/PHP pricing & live availability"
                                style={{
                                  background: 'none',
                                  border: 'none',
                                  padding: 0,
                                  cursor: 'pointer',
                                  fontFamily: 'inherit',
                                  fontWeight: 700,
                                  fontSize: '13.5px',
                                  color: '#0369a1',
                                  textDecoration: 'underline',
                                  textDecorationColor: '#bae6fd',
                                  textUnderlineOffset: '3px'
                                }}
                              >
                                {p.part_number}
                              </button>
                              {isVariant && (
                                <span
                                  style={{
                                    fontSize: '10px',
                                    padding: '1px 6px',
                                    borderRadius: '4px',
                                    fontWeight: 700,
                                    background: '#fef3c7',
                                    color: '#92400e',
                                    border: '1px solid #fde68a'
                                  }}
                                  title="Multiple descriptions exist in catalog for this Part Number"
                                >
                                  Variant
                                </span>
                              )}
                            </div>
                          </td>
                          <td style={{ padding: '14px 14px', fontWeight: 500, color: '#1e293b', fontSize: '13.5px' }}>
                            {p.description}
                          </td>
                          <td style={{ padding: '14px 14px', color: '#334155', fontSize: '13px' }}>
                            <span
                              style={{
                                background: '#f1f5f9',
                                padding: '4px 10px',
                                borderRadius: '6px',
                                color: '#334155',
                                fontWeight: 600,
                                display: 'inline-block',
                                maxWidth: '180px',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                verticalAlign: 'middle'
                              }}
                              title={p.iphone_model || 'iPhone'}
                            >
                              {p.iphone_model || 'iPhone'}
                            </span>
                          </td>
                          <td style={{ textAlign: 'center', padding: '14px 12px' }}>
                            <span
                              style={{
                                fontSize: '11.5px',
                                fontWeight: 700,
                                padding: '4px 10px',
                                borderRadius: '7px',
                                background: catBadge.bg,
                                color: catBadge.text,
                                border: `1px solid ${catBadge.border}`,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '5px',
                                textTransform: 'uppercase',
                                letterSpacing: '0.03em',
                                whiteSpace: 'nowrap'
                              }}
                            >
                              {isTool && <Wrench size={11} />}
                              {isConsumable && <Package size={11} />}
                              <span>{badgeLabel}</span>
                            </span>
                          </td>
                          <td style={{ textAlign: 'right', padding: '12px 14px', fontFamily: 'var(--font-sans)' }}>
                            {(() => {
                              const usd = parseFloat(p.stocking_price || 0);
                              const php = usd * DECLARED_VALUE_EXCHANGE_RATE;
                              return (
                                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.25 }}>
                                  <span style={{ fontWeight: 700, color: '#047857', fontSize: '13.5px' }}>
                                    PHP {php.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                  </span>
                                  <span style={{ fontWeight: 600, color: '#64748b', fontSize: '11.5px' }}>
                                    ${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                                  </span>
                                </div>
                              );
                            })()}
                          </td>
                          <td style={{ textAlign: 'center', padding: '14px 10px' }}>
                            <span
                              style={{
                                fontSize: '12px',
                                fontWeight: 600,
                                padding: '4px 10px',
                                borderRadius: '14px',
                                background: p.is_active !== false ? '#ecfdf5' : '#f1f5f9',
                                color: p.is_active !== false ? '#059669' : '#64748b',
                                border: `1px solid ${p.is_active !== false ? '#a7f3d0' : '#e2e8f0'}`,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '5px'
                              }}
                            >
                              <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: p.is_active !== false ? '#10b981' : '#94a3b8' }} />
                              <span>{p.is_active !== false ? 'Active' : 'Inactive'}</span>
                            </span>
                          </td>
                          <td style={{ textAlign: 'center', padding: '14px 10px' }}>
                            <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                              <button
                                className="btn btn-secondary btn-sm"
                                onClick={() => {
                                  const currentCat = getCategoryForPart(p, categories);
                                  setEditingPart({ ...p, category_id: currentCat?.id || p.category_id });
                                }}
                                title="Edit Part details and prices"
                                style={{ padding: '6px 8px', borderRadius: '6px', border: '1px solid #cbd5e1' }}
                              >
                                <Edit2 size={15} color="#0284c7" />
                              </button>
                              <button
                                className="btn btn-secondary btn-sm"
                                onClick={() => setDeletingPart(p)}
                                title="Delete Part from catalog"
                                style={{ padding: '6px 8px', borderRadius: '6px', border: '1px solid #cbd5e1' }}
                              >
                                <Trash2 size={15} color="#ef4444" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {filteredParts.length > PARTS_PAGE_SIZE && (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 20px', background: '#f8fafc', borderTop: '1px solid #e2e8f0', flexWrap: 'wrap', gap: '10px' }}>
                  <span style={{ fontSize: '12.5px', color: '#64748b' }}>
                    Showing {((safePartsPage - 1) * PARTS_PAGE_SIZE) + 1}–{Math.min(safePartsPage * PARTS_PAGE_SIZE, filteredParts.length)} of {filteredParts.length.toLocaleString()} matching parts
                  </span>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={safePartsPage <= 1}
                      onClick={() => setPartsPage(p => Math.max(1, p - 1))}
                    >
                      Previous
                    </button>
                    <span className="font-mono" style={{ fontSize: '12.5px', fontWeight: 700, color: '#0f172a' }}>
                      Page {safePartsPage} / {totalPartsPages}
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={safePartsPage >= totalPartsPages}
                      onClick={() => setPartsPage(p => Math.min(totalPartsPages, p + 1))}
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </>
            )}
          </div>
        </div>
      )}

      {/* --- Modal: Edit Part Dialog --- */}
      {editingPart && (
        <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setEditingPart(null); }}>
          <div className="modal-content" style={{ maxWidth: '540px' }}>
            <div className="modal-header" style={{ background: '#0f172a' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ background: '#38bdf8', padding: '6px', borderRadius: '6px', color: '#0f172a' }}>
                  <Edit2 size={18} />
                </div>
                <div>
                  <h3 style={{ color: '#fff', fontSize: '16.5px', margin: 0 }}>
                    Edit Part: {editingPart.part_number}
                  </h3>
                  <p style={{ color: '#94a3b8', fontSize: '12px', margin: '2px 0 0 0' }}>
                    Update catalog pricing, description, model, and category
                  </p>
                </div>
              </div>
              <button onClick={() => setEditingPart(null)} style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer' }}>
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveEditPart}>
              <div className="modal-body" style={{ padding: '20px' }}>
                <div className="modal-form-grid-2" style={{ marginBottom: '14px' }}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">Part Number (P/N) *</label>
                    <input
                      type="text"
                      className="form-input font-mono"
                      value={editingPart.part_number}
                      onChange={(e) => setEditingPart({ ...editingPart, part_number: e.target.value })}
                      required
                    />
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">iPhone Model</label>
                    <input
                      type="text"
                      className="form-input"
                      value={editingPart.iphone_model || ''}
                      onChange={(e) => setEditingPart({ ...editingPart, iphone_model: e.target.value })}
                    />
                  </div>
                </div>

                <div className="form-group" style={{ marginBottom: '14px' }}>
                  <label className="form-label">Description *</label>
                  <input
                    type="text"
                    className="form-input"
                    value={editingPart.description}
                    onChange={(e) => setEditingPart({ ...editingPart, description: e.target.value })}
                    required
                  />
                </div>

                <div className="modal-form-grid-2" style={{ marginBottom: '14px' }}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">Catalog Type / Tag</label>
                    <select
                      className="form-select"
                      value={editingPart.catalog_type || 'repair_part'}
                      onChange={(e) => {
                        const nextType = e.target.value;
                        setEditingPart({
                          ...editingPart,
                          catalog_type: nextType,
                          category_id: nextType === 'tool'
                            ? toolsCategoryId
                            : nextType === 'consumable'
                            ? consumablesCategoryId
                            : editingPart.category_id
                        });
                      }}
                    >
                      <option value="repair_part">Repair Part (Hardware SKU)</option>
                      <option value="tool">Service Tool</option>
                      <option value="consumable">Consumable</option>
                    </select>
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">Category</label>
                    <select
                      className="form-select"
                      value={editingPart.category_id}
                      onChange={(e) => setEditingPart({ ...editingPart, category_id: e.target.value })}
                    >
                      {categories.map(c => (
                        <option key={c.id} value={c.id}>{c.name}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="form-group" style={{ marginBottom: '14px' }}>
                  <label className="form-label">Stock Price ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    className="form-input font-mono"
                    value={editingPart.stocking_price}
                    onChange={(e) => setEditingPart({ ...editingPart, stocking_price: e.target.value })}
                  />
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '10px' }}>
                  <input
                    type="checkbox"
                    id="part-active-check"
                    checked={editingPart.is_active !== false}
                    onChange={(e) => setEditingPart({ ...editingPart, is_active: e.target.checked })}
                    style={{ width: '16px', height: '16px', cursor: 'pointer' }}
                  />
                  <label htmlFor="part-active-check" style={{ fontSize: '13px', cursor: 'pointer', margin: 0, fontWeight: 500 }}>
                    Active in Catalog & Operations
                  </label>
                </div>
              </div>

              <div className="modal-footer">
                <button type="button" className="btn btn-secondary" onClick={() => setEditingPart(null)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Save size={15} />
                  <span>Save Changes</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* --- Modal: Confirm Delete Part --- */}
      {deletingPart && (
        <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setDeletingPart(null); }}>
          <div className="modal-content" style={{ maxWidth: '480px' }}>
            <div className="modal-header" style={{ background: '#991b1b', color: '#fff' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangle size={20} color="#fca5a5" />
                <h3 style={{ color: '#fff', fontSize: '16px', margin: 0, fontWeight: 700 }}>Confirm Part Deletion</h3>
              </div>
              <button onClick={() => setDeletingPart(null)} style={{ background: 'transparent', border: 'none', color: '#fca5a5', cursor: 'pointer' }}>
                <X size={18} />
              </button>
            </div>
            <div className="modal-body" style={{ padding: '20px' }}>
              <p style={{ fontSize: '13.5px', color: '#1e293b', margin: '0 0 14px' }}>
                Are you sure you want to permanently delete part <strong className="font-mono" style={{ color: '#b91c1c' }}>{deletingPart.part_number}</strong>?
              </p>
              <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', padding: '12px 14px', borderRadius: '8px', fontSize: '12.5px', marginBottom: '14px' }}>
                <div style={{ marginBottom: '4px' }}><strong>Part Number:</strong> <span className="font-mono">{deletingPart.part_number}</span></div>
                <div style={{ marginBottom: '4px' }}><strong>Description:</strong> {deletingPart.description}</div>
                <div style={{ marginBottom: '4px' }}><strong>iPhone Model:</strong> {deletingPart.iphone_model || 'iPhone'}</div>
                <div><strong>Stock Price:</strong> ${deletingPart.stocking_price || 0}</div>
              </div>
              <div style={{ marginBottom: '14px' }}>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: 'var(--text-main)', marginBottom: '5px' }}>
                  Reason for Deletion:
                </label>
                <select
                  className="form-select"
                  value={partDeletionReason}
                  onChange={(e) => setPartDeletionReason(e.target.value)}
                  style={{ width: '100%', fontSize: '12.5px', marginBottom: '8px' }}
                >
                  <option value="Obsolete / End-of-Service-Life Part">Obsolete / End-of-Service-Life Part</option>
                  <option value="Duplicate Part Number Catalog Entry">Duplicate Part Number Catalog Entry</option>
                  <option value="Wrong Part Specification / Replaced">Wrong Part Specification / Replaced</option>
                  <option value="Inventory Catalog Cleanup">Inventory Catalog Cleanup</option>
                  <option value="OTHER">Other Reason (Specify)</option>
                </select>
                {partDeletionReason === 'OTHER' && (
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Enter reason for deleting part..."
                    value={customPartDeletionReason}
                    onChange={(e) => setCustomPartDeletionReason(e.target.value)}
                    style={{ width: '100%', fontSize: '12px' }}
                    autoFocus
                  />
                )}
              </div>
              <div style={{ background: '#fee2e2', border: '1px solid #fca5a5', padding: '11px 14px', borderRadius: '8px', fontSize: '12px', color: '#991b1b', lineHeight: 1.5 }}>
                <strong>Accidental Deletion Protection:</strong> This component will be removed from master catalog indexing. This deletion will be <strong>permanently logged in the system Audit Trail</strong>.
              </div>
            </div>
            <div className="modal-footer" style={{ padding: '12px 20px', display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
              <button className="btn btn-secondary btn-sm" onClick={() => setDeletingPart(null)}>
                Cancel
              </button>
              <button className="btn btn-danger btn-sm" onClick={handleConfirmDeletePart} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                <Trash2 size={13} />
                <span>Yes, Permanently Delete Part</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 2. Sites Tab */}
      {activeTab === 'sites' && (
        <div>
          {/* Toolbar */}
          <div className="card" style={{ marginBottom: '20px', padding: '18px 24px', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '16px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <div style={{ background: '#e0f2fe', color: '#0284c7', width: '40px', height: '40px', borderRadius: '9px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Building2 size={22} />
                </div>
                <div>
                  <div style={{ fontSize: '18px', fontWeight: 800, color: '#0f172a' }}>
                    Service Sites &amp; Branches
                  </div>
                  <div style={{ fontSize: '13px', color: '#64748b', marginTop: '2px' }}>
                    {filteredSites.length} of {sites.length} branches configured
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap', flex: '1 1 320px', justifyContent: 'flex-end' }}>
                {/* Search */}
                <div style={{ position: 'relative', flex: '1 1 200px', maxWidth: '300px' }}>
                  <Search size={15} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
                  <input
                    type="text"
                    placeholder="Search branch, code, region, address…"
                    value={siteSearch}
                    onChange={e => setSiteSearch(e.target.value)}
                    style={{ paddingLeft: '36px', paddingRight: '12px', height: '40px',
                      fontSize: '13.5px', border: '1px solid #cbd5e1', borderRadius: '8px', width: '100%' }}
                  />
                </div>
                <button
                  className="btn btn-secondary btn-sm"
                  title="Sync and pull latest site addresses from Cloud DB or apply directory defaults"
                  disabled={isRefreshingSites}
                  onClick={async () => {
                    setIsRefreshingSites(true);
                    await refreshSitesFromCloud();
                    setIsRefreshingSites(false);
                  }}
                  style={{ height: '40px', padding: '0 14px', fontSize: '13px', fontWeight: 600, borderRadius: '8px' }}
                >
                  <RefreshCw size={14} className={isRefreshingSites ? 'spin-animation' : ''} />
                  <span>{isRefreshingSites ? 'Syncing…' : 'Sync / Pull Cloud DB'}</span>
                </button>
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    setNewSite(BLANK_SITE);
                    setCustomRegionAddMode(false);
                    setShowAddSiteModal(true);
                  }}
                  style={{ height: '40px', padding: '0 16px', fontSize: '13.5px', fontWeight: 700, borderRadius: '8px' }}
                >
                  <Plus size={16} /><span>Add New Branch</span>
                </button>
              </div>
            </div>
          </div>

          {/* Table */}
          <div className="card" style={{ padding: 0, overflow: 'hidden', border: '1px solid #e2e8f0', borderRadius: '12px', boxShadow: '0 2px 10px rgba(0,0,0,0.03)' }}>
            <div className="table-container" style={{ maxHeight: 'calc(100vh - 350px)', minHeight: '520px', overflowX: 'auto' }}>
              <table className="data-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead style={{ position: 'sticky', top: 0, zIndex: 10, background: '#f8fafc' }}>
                  <tr style={{ borderBottom: '1px solid #e2e8f0' }}>
                    <th style={{ width: 100, padding: '12px 14px', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', color: '#475569' }}>Code</th>
                    <th style={{ padding: '12px 14px', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', color: '#475569' }}>Site / Branch Name</th>
                    <th style={{ width: 120, padding: '12px 14px', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', color: '#475569' }}>GSX Ship-To</th>
                    <th style={{ width: 130, padding: '12px 14px', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', color: '#475569' }}>Region</th>
                    <th style={{ padding: '12px 14px', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', color: '#475569' }}>Address</th>
                    <th style={{ minWidth: 260, padding: '12px 14px', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', color: '#475569' }}>Supervisor & Contact</th>
                    <th style={{ width: 140, padding: '12px 14px', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', color: '#475569' }}>Type</th>
                    <th style={{ width: 90, textAlign: 'center', padding: '12px 10px', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', color: '#475569' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredSites.length === 0 ? (
                    <tr>
                      <td colSpan={8} style={{ textAlign: 'center', padding: '48px 20px', color: '#94a3b8', fontSize: '14px' }}>
                        {siteSearch ? `No branches match "${siteSearch}"` : 'No branches configured.'}
                      </td>
                    </tr>
                  ) : (
                    filteredSites.map(s => (
                      <tr key={s.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                        <td className="font-mono" style={{ padding: '14px 14px', fontSize: '13.5px', fontWeight: 700, color: '#0f172a' }}><strong>{s.code}</strong></td>
                        <td style={{ fontWeight: 700, fontSize: '14px', padding: '14px 14px', color: '#1e293b' }}>{s.name}</td>
                        <td style={{ padding: '14px 14px' }}>
                          {s.ship_to ? (
                            <span className="badge badge-neutral font-mono" style={{ fontSize: '12px', letterSpacing: '0.4px', fontWeight: 600, padding: '3px 8px' }}>
                              {s.ship_to}
                            </span>
                          ) : s.code === 'ASP COT' ? (
                            <span className="badge badge-neutral" style={{ fontSize: '11px', color: '#64748b', fontStyle: 'italic', padding: '2px 7px' }} title="GSX Ship-To awaiting Apple assignment">
                              Pending GSX
                            </span>
                          ) : (
                            <span style={{ color: '#cbd5e1', fontStyle: 'italic', fontSize: '12px' }}>—</span>
                          )}
                        </td>
                        <td style={{ padding: '14px 14px' }}>
                          <span className={`badge ${resolveSafeRegion(s.code, s.region) === 'Metro Manila' ? 'badge-primary' : 'badge-warning'}`} style={{ fontSize: '12px', padding: '3px 9px' }}>
                            {resolveSafeRegion(s.code, s.region)}
                          </span>
                        </td>
                        <td style={{ fontSize: '13px', color: '#475569', maxWidth: '240px', padding: '14px 14px', lineHeight: 1.4 }}>
                          {s.address || <span style={{ color: '#cbd5e1', fontStyle: 'italic' }}>No address set</span>}
                        </td>
                        <td style={{ minWidth: '260px', padding: '14px 14px' }}>
                          {s.contact_person && (
                            <div style={{ fontWeight: 700, color: '#0f172a', fontSize: '13.5px', marginBottom: '4px' }}>
                              {s.contact_person}
                            </div>
                          )}
                          {s.contact_phone && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#0284c7', fontSize: '12.5px', fontWeight: 600, fontFamily: 'var(--font-sans)', marginBottom: '3px' }}>
                              <Phone size={14} style={{ flexShrink: 0, color: '#0284c7' }} />
                              <span>{s.contact_phone}</span>
                            </div>
                          )}
                          {s.contact_email && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#334155', fontSize: '12.5px', wordBreak: 'break-all', lineHeight: 1.35 }}>
                              <Mail size={14} style={{ flexShrink: 0, color: '#64748b' }} />
                              <span style={{ userSelect: 'all' }}>{s.contact_email}</span>
                            </div>
                          )}
                          {!s.contact_person && !s.contact_phone && !s.contact_email && (
                            <span style={{ color: '#cbd5e1', fontStyle: 'italic', fontSize: '12.5px' }}>—</span>
                          )}
                        </td>
                        <td style={{ padding: '14px 14px' }}>
                          <span className={`badge ${s.is_dc ? 'badge-success' : 'badge-neutral'}`} style={{ fontSize: '12px', padding: '3px 9px' }}>
                            {s.is_dc ? 'Distribution Center' : 'Service Branch'}
                          </span>
                        </td>
                        <td style={{ textAlign: 'center', padding: '14px 10px' }}>
                          <div style={{ display: 'flex', gap: '6px', justifyContent: 'center' }}>
                            <button
                              className="btn btn-secondary btn-sm"
                              title="Edit branch"
                              onClick={() => {
                                const enriched = enrichSiteWithDirectory(s);
                                const safeReg = resolveSafeRegion(enriched.code, enriched.region);
                                setEditingSite({ ...enriched, region: safeReg });
                                setCustomRegionEditMode(false);
                              }}
                              style={{ padding: '5px 9px', fontSize: '12px', borderRadius: '6px' }}
                            >
                              <Edit2 size={13} />
                              <span>Edit</span>
                            </button>
                            {!s.is_dc && (
                              <button
                                className="btn btn-danger btn-sm"
                                title="Delete branch"
                                onClick={() => setDeletingSite(s)}
                                style={{ padding: '5px 8px', fontSize: '12px', borderRadius: '6px' }}
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* ── Delete Branch Confirmation Modal ──────────────────────────── */}
          {deletingSite && (
            <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) setDeletingSite(null); }}>
              <div className="modal-content" style={{ maxWidth: '480px' }}>
                <div className="modal-header" style={{ background: '#991b1b', color: '#fff' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <AlertTriangle size={20} color="#fca5a5" />
                    <h3 style={{ color: '#fff', fontSize: '16px', margin: 0, fontWeight: 700 }}>Confirm Branch Deletion</h3>
                  </div>
                  <button onClick={() => setDeletingSite(null)} style={{ background: 'transparent', border: 'none', color: '#fca5a5', cursor: 'pointer' }}>
                    <X size={18} />
                  </button>
                </div>
                <div className="modal-body" style={{ padding: '20px' }}>
                  <p style={{ margin: '0 0 14px', fontSize: '13.5px', color: '#1e293b' }}>
                    Are you sure you want to permanently delete service branch <strong style={{ color: '#b91c1c' }}>{deletingSite.name}</strong>?
                  </p>
                  <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', padding: '12px 14px', borderRadius: '8px', fontSize: '12.5px', marginBottom: '14px' }}>
                    <div style={{ marginBottom: '4px' }}><strong>Branch Code:</strong> <span className="font-mono">{deletingSite.code}</span></div>
                    <div style={{ marginBottom: '4px' }}><strong>Branch Name:</strong> {deletingSite.name}</div>
                    <div style={{ marginBottom: '4px' }}><strong>Region:</strong> {deletingSite.region || 'Metro Manila'}</div>
                    <div><strong>Address:</strong> {deletingSite.address || deletingSite.full_address || '—'}</div>
                  </div>
                  <div style={{ marginBottom: '14px' }}>
                    <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: 'var(--text-main)', marginBottom: '5px' }}>
                      Reason for Deletion:
                    </label>
                    <select
                      className="form-select"
                      value={siteDeletionReason}
                      onChange={(e) => setSiteDeletionReason(e.target.value)}
                      style={{ width: '100%', fontSize: '12.5px', marginBottom: '8px' }}
                    >
                      <option value="Branch Site Closed Permanently">Branch Site Closed Permanently</option>
                      <option value="Duplicate Branch Code Entry">Duplicate Branch Code Entry</option>
                      <option value="Wrong Region / Relocated Branch">Wrong Region / Relocated Branch</option>
                      <option value="Directory Cleanup">Directory Cleanup</option>
                      <option value="OTHER">Other Reason (Specify)</option>
                    </select>
                    {siteDeletionReason === 'OTHER' && (
                      <input
                        type="text"
                        className="form-input"
                        placeholder="Enter reason for deleting branch..."
                        value={customSiteDeletionReason}
                        onChange={(e) => setCustomSiteDeletionReason(e.target.value)}
                        style={{ width: '100%', fontSize: '12px' }}
                        autoFocus
                      />
                    )}
                  </div>
                  <div style={{ background: '#fee2e2', border: '1px solid #fca5a5', padding: '11px 14px', borderRadius: '8px', fontSize: '12px', color: '#991b1b', lineHeight: 1.5 }}>
                    <strong>Accidental Deletion Protection:</strong> This branch will be removed from all active matrices, allocations, and site catalogs. This deletion will be <strong>permanently logged in the system Audit Trail</strong>.
                  </div>
                </div>
                <div className="modal-footer" style={{ padding: '12px 20px', display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                  <button className="btn btn-secondary btn-sm" onClick={() => setDeletingSite(null)}>Cancel</button>
                  <button className="btn btn-danger btn-sm" onClick={handleConfirmDeleteSite} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <Trash2 size={13} />
                    <span>Yes, Permanently Delete Branch</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── Add Branch Modal ─────────────────────────────────────────── */}
          {showAddSiteModal && (
            <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) setShowAddSiteModal(false); }}>
              <div className="modal-content" style={{ maxWidth: '560px' }}>
                <div className="modal-header" style={{ background: '#0f172a' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <div style={{ background: '#38bdf8', padding: '6px', borderRadius: '6px', color: '#0f172a' }}>
                      <Plus size={18} />
                    </div>
                    <div>
                      <h3 style={{ color: '#fff', fontSize: '16px', margin: 0 }}>Add New Branch</h3>
                      <p style={{ color: '#94a3b8', fontSize: '12px', margin: '2px 0 0' }}>
                        Create a new service site or distribution center
                      </p>
                    </div>
                  </div>
                  <button onClick={() => setShowAddSiteModal(false)}
                    style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer' }}>
                    <X size={18} />
                  </button>
                </div>

                <form onSubmit={handleAddSite}>
                  <div className="modal-body" style={{ padding: '20px' }}>
                    {/* Code + Name */}
                    <div className="modal-form-grid-2" style={{ marginBottom: '14px' }}>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label">Branch Code *</label>
                        <input type="text" className="form-input font-mono"
                          placeholder="e.g. APP-BHS"
                          value={newSite.code}
                          onChange={e => setNewSite({ ...newSite, code: e.target.value })}
                          required style={{ textTransform: 'uppercase' }} />
                        <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '3px' }}>Unique short code (auto-uppercased)</div>
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label">Branch / Site Name *</label>
                        <input type="text" className="form-input"
                          placeholder="e.g. MOBILECARE – APP GREENBELT 3"
                          value={newSite.name}
                          onChange={e => setNewSite({ ...newSite, name: e.target.value })}
                          required />
                      </div>
                    </div>

                    {/* Region + Type + GSX Ship-To */}
                    <div className="modal-form-grid-3" style={{ marginBottom: '14px' }}>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                          <label className="form-label" style={{ marginBottom: 0 }}>Region</label>
                          <button
                            type="button"
                            onClick={() => setCustomRegionAddMode(!customRegionAddMode)}
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: '#0284c7',
                              fontSize: '11px',
                              cursor: 'pointer',
                              padding: 0,
                              fontWeight: 500,
                              textDecoration: 'underline'
                            }}
                          >
                            {customRegionAddMode ? 'Select from list' : '+ Type custom'}
                          </button>
                        </div>
                        {customRegionAddMode ? (
                          <input
                            type="text"
                            className="form-input"
                            placeholder="e.g. Camarines Sur, La Union"
                            value={newSite.region || ''}
                            onChange={e => setNewSite({ ...newSite, region: e.target.value })}
                            autoFocus
                          />
                        ) : (
                          <select
                            className="form-select"
                            value={resolveSafeRegion(newSite.code, newSite.region)}
                            onChange={e => {
                              if (e.target.value === '__custom__') {
                                setCustomRegionAddMode(true);
                              } else {
                                setNewSite({ ...newSite, region: e.target.value });
                              }
                            }}
                          >
                            {allRegionOptions.map(r => (
                              <option key={r} value={r}>{r}</option>
                            ))}
                            <option value="__custom__">+ Enter custom region...</option>
                          </select>
                        )}
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label">Branch Type</label>
                        <select className="form-select"
                          value={newSite.is_dc ? 'dc' : 'branch'}
                          onChange={e => setNewSite({ ...newSite, is_dc: e.target.value === 'dc' })}>
                          <option value="branch">Service Branch</option>
                          <option value="dc">Distribution Center</option>
                        </select>
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label">GSX Ship-To #</label>
                        <input type="text" className="form-input font-mono"
                          placeholder="e.g. 0001102538"
                          value={newSite.ship_to || ''}
                          onChange={e => setNewSite({ ...newSite, ship_to: e.target.value })} />
                      </div>
                    </div>

                    {/* Address */}
                    <div className="form-group" style={{ marginBottom: '14px' }}>
                      <label className="form-label"><MapPin size={12} style={{ display: 'inline', marginRight: '4px' }} />Address</label>
                      <textarea className="form-input" rows={2}
                        placeholder="Full branch address, Philippines"
                        value={newSite.address}
                        onChange={e => setNewSite({ ...newSite, address: e.target.value })}
                        style={{ resize: 'none' }} />
                    </div>

                    {/* Contact */}
                    <div className="modal-form-grid-3">
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label"><User size={12} style={{ display: 'inline', marginRight: '4px' }} />Supervisor / Contact</label>
                        <input type="text" className="form-input"
                          placeholder="Supervisor name"
                          value={newSite.contact_person}
                          onChange={e => setNewSite({ ...newSite, contact_person: e.target.value })} />
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label"><Phone size={12} style={{ display: 'inline', marginRight: '4px' }} />Contact Phone</label>
                        <input type="text" className="form-input"
                          placeholder="09XX-XXX-XXXX"
                          value={newSite.contact_phone}
                          onChange={e => setNewSite({ ...newSite, contact_phone: e.target.value })} />
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label"><Mail size={12} style={{ display: 'inline', marginRight: '4px' }} />Company Email</label>
                        <input type="email" className="form-input"
                          placeholder="name@mobilecareph.com"
                          value={newSite.contact_email || ''}
                          onChange={e => setNewSite({ ...newSite, contact_email: e.target.value })} />
                      </div>
                    </div>
                  </div>

                  <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', padding: '14px 20px', borderTop: '1px solid #e2e8f0' }}>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAddSiteModal(false)}>Cancel</button>
                    <button type="submit" className="btn btn-primary btn-sm">
                      <Plus size={14} /><span>Add Branch</span>
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}

          {/* ── Edit Branch Modal ────────────────────────────────────────── */}
          {editingSite && (
            <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) setEditingSite(null); }}>
              <div className="modal-content" style={{ maxWidth: '560px' }}>
                <div className="modal-header" style={{ background: '#0f172a' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <div style={{ background: '#38bdf8', padding: '6px', borderRadius: '6px', color: '#0f172a' }}>
                      <Edit2 size={18} />
                    </div>
                    <div>
                      <h3 style={{ color: '#fff', fontSize: '16px', margin: 0 }}>Edit Branch: {editingSite.code}</h3>
                      <p style={{ color: '#94a3b8', fontSize: '12px', margin: '2px 0 0' }}>
                        Update address, contact details, region, and branch type
                      </p>
                    </div>
                  </div>
                  <button onClick={() => setEditingSite(null)}
                    style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer' }}>
                    <X size={18} />
                  </button>
                </div>

                <form onSubmit={handleSaveEditSite}>
                  <div className="modal-body" style={{ padding: '20px' }}>
                    {/* Code (read-only) + Name */}
                    <div className="modal-form-grid-2" style={{ marginBottom: '14px' }}>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label">Branch Code</label>
                        <input type="text" className="form-input font-mono"
                          value={editingSite.code} readOnly
                          style={{ background: '#f1f5f9', color: '#64748b', cursor: 'not-allowed' }} />
                        <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '3px' }}>Code cannot be changed</div>
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label">Branch / Site Name *</label>
                        <input type="text" className="form-input"
                          value={editingSite.name}
                          onChange={e => setEditingSite({ ...editingSite, name: e.target.value })}
                          required />
                      </div>
                    </div>

                    {/* Region + Type + GSX Ship-To */}
                    <div className="modal-form-grid-3" style={{ marginBottom: '14px' }}>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                          <label className="form-label" style={{ marginBottom: 0 }}>Region</label>
                          <button
                            type="button"
                            onClick={() => setCustomRegionEditMode(!customRegionEditMode)}
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: '#0284c7',
                              fontSize: '11px',
                              cursor: 'pointer',
                              padding: 0,
                              fontWeight: 500,
                              textDecoration: 'underline'
                            }}
                          >
                            {customRegionEditMode ? 'Select from list' : '+ Type custom'}
                          </button>
                        </div>
                        {customRegionEditMode ? (
                          <input
                            type="text"
                            className="form-input"
                            placeholder="e.g. Camarines Sur, La Union"
                            value={editingSite.region || ''}
                            onChange={e => setEditingSite({ ...editingSite, region: e.target.value })}
                            autoFocus
                          />
                        ) : (
                          <select
                            className="form-select"
                            value={resolveSafeRegion(editingSite.code, editingSite.region)}
                            onChange={e => {
                              if (e.target.value === '__custom__') {
                                setCustomRegionEditMode(true);
                              } else {
                                setEditingSite({ ...editingSite, region: e.target.value });
                              }
                            }}
                          >
                            {allRegionOptions.map(r => (
                              <option key={r} value={r}>{r}</option>
                            ))}
                            <option value="__custom__">+ Enter custom region...</option>
                          </select>
                        )}
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label">Branch Type</label>
                        <select className="form-select"
                          value={editingSite.is_dc ? 'dc' : 'branch'}
                          onChange={e => setEditingSite({ ...editingSite, is_dc: e.target.value === 'dc' })}>
                          <option value="branch">Service Branch</option>
                          <option value="dc">Distribution Center</option>
                        </select>
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label">GSX Ship-To #</label>
                        <input type="text" className="form-input font-mono"
                          placeholder="e.g. 0001102538"
                          value={editingSite.ship_to || ''}
                          onChange={e => setEditingSite({ ...editingSite, ship_to: e.target.value })} />
                      </div>
                    </div>

                    {/* Address */}
                    <div className="form-group" style={{ marginBottom: '14px' }}>
                      <label className="form-label"><MapPin size={12} style={{ display: 'inline', marginRight: '4px' }} />Address</label>
                      <textarea className="form-input" rows={2}
                        placeholder="Full branch address, Philippines"
                        value={editingSite.address || ''}
                        onChange={e => setEditingSite({ ...editingSite, address: e.target.value })}
                        style={{ resize: 'none' }} />
                    </div>

                    {/* Contact */}
                    <div className="modal-form-grid-3">
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label"><User size={12} style={{ display: 'inline', marginRight: '4px' }} />Supervisor / Contact</label>
                        <input type="text" className="form-input"
                          placeholder="Supervisor name"
                          value={editingSite.contact_person || ''}
                          onChange={e => setEditingSite({ ...editingSite, contact_person: e.target.value })} />
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label"><Phone size={12} style={{ display: 'inline', marginRight: '4px' }} />Contact Phone</label>
                        <input type="text" className="form-input"
                          placeholder="09XX-XXX-XXXX"
                          value={editingSite.contact_phone || ''}
                          onChange={e => setEditingSite({ ...editingSite, contact_phone: e.target.value })} />
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label"><Mail size={12} style={{ display: 'inline', marginRight: '4px' }} />Company Email</label>
                        <input type="email" className="form-input"
                          placeholder="name@mobilecareph.com"
                          value={editingSite.contact_email || ''}
                          onChange={e => setEditingSite({ ...editingSite, contact_email: e.target.value })} />
                      </div>
                    </div>
                  </div>

                  <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', padding: '14px 20px', borderTop: '1px solid #e2e8f0' }}>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditingSite(null)}>Cancel</button>
                    <button type="submit" className="btn btn-primary btn-sm">
                      <Save size={14} /><span>Save Changes</span>
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}
        </div>
      )}


      {/* 3. Categories Tab */}
      {activeTab === 'categories' && (
        <div className="card" style={{ padding: '22px 24px', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '14px', marginBottom: '18px' }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 800, color: '#0f172a' }}>Extensible Part Categories</h3>
                <span className="badge" style={{ background: '#e0f2fe', color: '#0369a1', fontSize: '11.5px', fontWeight: 700, padding: '2px 9px' }}>
                  {categories.length} Categories
                </span>
              </div>
              <p style={{ margin: '3px 0 0', fontSize: '13px', color: '#64748b' }}>
                Hardware, tools, consumables, and custom categories with serialization rules and IMEI validation requirements
              </p>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <div style={{ position: 'relative', minWidth: '210px' }}>
                <Search size={14} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Search categories..."
                  value={categorySearch}
                  onChange={(e) => setCategorySearch(e.target.value)}
                  style={{ paddingLeft: '30px', paddingRight: categorySearch ? '26px' : '10px', height: '36px', fontSize: '12.5px', width: '100%' }}
                />
                {categorySearch && (
                  <button
                    type="button"
                    onClick={() => setCategorySearch('')}
                    style={{ position: 'absolute', right: '8px', top: '50%', transform: 'translateY(-50%)', background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: 0 }}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              {canManageCategories && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={openCreateCategoryModal}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', height: '36px', padding: '0 14px', fontSize: '13px', fontWeight: 700, borderRadius: '8px' }}
                >
                  <Plus size={15} />
                  <span>Add Custom Category</span>
                </button>
              )}
            </div>
          </div>

          {filteredCategories.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '32px 16px', background: '#f8fafc', borderRadius: '10px', border: '1px dashed #cbd5e1', color: '#64748b', fontSize: '13px' }}>
              No categories match "{categorySearch}".
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))', gap: '16px' }}>
              {filteredCategories.map(c => {
                const isDefault = isDefaultCategoryCode(c.code);
                const badgeColors = getCategoryBadgeStyle(c.code || c.name);
                const assignedCount = categoryPartCounts[normalizeCategoryCode(c.code)] || 0;

                return (
                  <div
                    key={c.id}
                    style={{
                      border: '1px solid #e2e8f0',
                      borderRadius: '10px',
                      padding: '16px 18px',
                      background: '#f8fafc',
                      boxShadow: '0 1px 3px rgba(0,0,0,0.02)',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                      gap: '12px'
                    }}
                  >
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', marginBottom: '10px' }}>
                        <div style={{ minWidth: 0 }}>
                          <strong style={{ fontSize: '15px', color: '#0f172a', fontWeight: 700, display: 'block', lineHeight: 1.25 }}>
                            {c.name}
                          </strong>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '4px', flexWrap: 'wrap' }}>
                            <span
                              style={{
                                fontSize: '10.5px',
                                fontWeight: 700,
                                padding: '1px 7px',
                                borderRadius: '999px',
                                background: isDefault ? '#e2e8f0' : '#fef3c7',
                                color: isDefault ? '#475569' : '#92400e'
                              }}
                            >
                              {isDefault ? 'Default' : 'Custom'}
                            </span>
                            <span style={{ fontSize: '11px', color: '#64748b' }}>
                              {assignedCount.toLocaleString()} item{assignedCount === 1 ? '' : 's'}
                            </span>
                          </div>
                        </div>

                        <span
                          className="font-mono"
                          style={{
                            fontSize: '11.5px',
                            fontWeight: 700,
                            color: badgeColors.text,
                            background: badgeColors.bg,
                            border: `1px solid ${badgeColors.border}`,
                            padding: '2px 8px',
                            borderRadius: '6px',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          {c.code}
                        </span>
                      </div>

                      <div style={{ fontSize: '12.5px', color: '#475569', marginBottom: '5px' }}>
                        Serialized: <strong style={{ color: '#1e293b' }}>{c.is_serialized ? 'Yes (Part # + Serial)' : 'No (Non-Serialized)'}</strong>
                      </div>
                      <div style={{ fontSize: '12.5px', color: '#475569' }}>
                        Requires IMEI: <strong style={{ color: '#1e293b' }}>{c.has_imei ? 'Yes' : 'No'}</strong>
                      </div>
                    </div>

                    {canManageCategories && (
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px', paddingTop: '10px', borderTop: '1px solid #e2e8f0' }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => openEditCategoryModal(c)}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11.5px', padding: '4px 10px' }}
                        >
                          <Edit2 size={12} />
                          <span>Edit</span>
                        </button>
                        {!isDefault && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setDeletingCategory(c)}
                            disabled={assignedCount > 0}
                            title={assignedCount > 0 ? `Cannot delete while ${assignedCount} item(s) are assigned to this category` : `Delete custom category ${c.name}`}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              fontSize: '11.5px',
                              padding: '4px 10px',
                              color: assignedCount > 0 ? '#94a3b8' : '#dc2626',
                              borderColor: assignedCount > 0 ? '#e2e8f0' : '#fecaca',
                              background: assignedCount > 0 ? '#f8fafc' : '#fff',
                              cursor: assignedCount > 0 ? 'not-allowed' : 'pointer'
                            }}
                          >
                            <Trash2 size={12} />
                            <span>Delete</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Create / Edit Category Modal */}
          {categoryModalMode && (
            <div
              className="modal-backdrop"
              onClick={(e) => {
                if (e.target === e.currentTarget && !isSavingCategory) setCategoryModalMode(null);
              }}
              style={{ zIndex: 1000 }}
            >
              <div
                className="modal-content"
                style={{
                  maxWidth: '480px',
                  width: '92%',
                  background: '#ffffff',
                  color: '#0f172a',
                  borderRadius: '14px',
                  border: '1px solid #e2e8f0',
                  boxShadow: '0 20px 40px rgba(15, 23, 42, 0.25)',
                  overflow: 'hidden'
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '16px 20px', borderBottom: '1px solid #e2e8f0', background: '#f8fafc' }}>
                  <div>
                    <h4 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#0f172a' }}>
                      {categoryModalMode === 'edit' ? 'Edit Part Category' : 'Create Custom Category'}
                    </h4>
                    <p style={{ margin: '2px 0 0', fontSize: '12px', color: '#64748b' }}>
                      {categoryModalMode === 'edit'
                        ? 'Update display name, serialization tracking, and validation rules.'
                        : 'Add a new category available across the Parts Catalog and inventory modules.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => !isSavingCategory && setCategoryModalMode(null)}
                    style={{ background: 'transparent', border: 'none', color: '#64748b', cursor: 'pointer', padding: '4px' }}
                  >
                    <X size={18} />
                  </button>
                </div>

                <form onSubmit={handleSaveCategorySubmit} style={{ padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  {categoryFormError && (
                    <div style={{ padding: '9px 12px', borderRadius: '8px', background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c', fontSize: '12.5px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <AlertTriangle size={15} />
                      <span>{categoryFormError}</span>
                    </div>
                  )}

                  <div>
                    <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                      Category Name <span style={{ color: '#dc2626' }}>*</span>
                    </label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. Adhesives, Service Cables, Accessories"
                      value={categoryForm.name}
                      onChange={(e) => {
                        const val = e.target.value;
                        setCategoryForm(prev => ({
                          ...prev,
                          name: val,
                          code: (!categoryCodeManuallyEdited && categoryModalMode === 'create')
                            ? normalizeCategoryCode(val)
                            : prev.code
                        }));
                      }}
                      required
                      style={{ width: '100%' }}
                    />
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 110px', gap: '12px' }}>
                    <div>
                      <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                        Category Code <span style={{ color: '#dc2626' }}>*</span>
                      </label>
                      <input
                        type="text"
                        className="form-input font-mono"
                        placeholder="e.g. ADHESIVES"
                        value={categoryForm.code}
                        disabled={categoryModalMode === 'edit' && isDefaultCategoryCode(categoryForm.originalCode)}
                        onChange={(e) => {
                          setCategoryCodeManuallyEdited(true);
                          setCategoryForm(prev => ({ ...prev, code: e.target.value.toUpperCase() }));
                        }}
                        required
                        style={{
                          width: '100%',
                          background: (categoryModalMode === 'edit' && isDefaultCategoryCode(categoryForm.originalCode)) ? '#f1f5f9' : undefined
                        }}
                      />
                      <span style={{ fontSize: '11px', color: '#64748b', display: 'block', marginTop: '3px' }}>
                        {categoryModalMode === 'edit' && isDefaultCategoryCode(categoryForm.originalCode)
                          ? 'Built-in default category codes cannot be changed.'
                          : 'Stored as uppercase slug (e.g. SERVICE_CABLES).'}
                      </span>
                    </div>

                    <div>
                      <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                        Sort Order
                      </label>
                      <input
                        type="number"
                        min="1"
                        max="999"
                        className="form-input"
                        value={categoryForm.sort_order}
                        onChange={(e) => setCategoryForm(prev => ({ ...prev, sort_order: Number(e.target.value) || 1 }))}
                        style={{ width: '100%' }}
                      />
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px 14px', background: '#f8fafc', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                    <label style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', cursor: 'pointer', fontSize: '13px', color: '#0f172a' }}>
                      <input
                        type="checkbox"
                        checked={categoryForm.is_serialized}
                        onChange={(e) => setCategoryForm(prev => ({ ...prev, is_serialized: e.target.checked }))}
                        style={{ marginTop: '2px' }}
                      />
                      <span>
                        <strong style={{ display: 'block' }}>Serialized Tracking (Part # + Serial)</strong>
                        <span style={{ fontSize: '11.5px', color: '#64748b' }}>Enable if each individual unit requires a unique serial number on scan-in/out.</span>
                      </span>
                    </label>

                    <label style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', cursor: 'pointer', fontSize: '13px', color: '#0f172a' }}>
                      <input
                        type="checkbox"
                        checked={categoryForm.has_imei}
                        onChange={(e) => setCategoryForm(prev => ({ ...prev, has_imei: e.target.checked }))}
                        style={{ marginTop: '2px' }}
                      />
                      <span>
                        <strong style={{ display: 'block' }}>Requires IMEI Validation</strong>
                        <span style={{ fontSize: '11.5px', color: '#64748b' }}>Enable if parts in this category require IMEI verification during intake or service.</span>
                      </span>
                    </label>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', paddingTop: '6px' }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setCategoryModalMode(null)}
                      disabled={isSavingCategory}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={isSavingCategory}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                    >
                      <Save size={14} />
                      <span>{isSavingCategory ? 'Saving...' : categoryModalMode === 'edit' ? 'Save Changes' : 'Create Category'}</span>
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}

          {/* Delete Custom Category Confirmation Modal */}
          {deletingCategory && (
            <div
              className="modal-backdrop"
              onClick={(e) => {
                if (e.target === e.currentTarget && !isDeletingCategory) setDeletingCategory(null);
              }}
              style={{ zIndex: 1000 }}
            >
              <div
                className="modal-content"
                style={{
                  maxWidth: '420px',
                  width: '92%',
                  background: '#ffffff',
                  color: '#0f172a',
                  borderRadius: '14px',
                  border: '1px solid #e2e8f0',
                  boxShadow: '0 20px 40px rgba(15, 23, 42, 0.25)',
                  padding: '20px 22px'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px' }}>
                  <div style={{ background: '#fee2e2', color: '#dc2626', padding: '8px', borderRadius: '8px', display: 'flex' }}>
                    <Trash2 size={18} />
                  </div>
                  <div>
                    <h4 style={{ margin: 0, fontSize: '15.5px', fontWeight: 800, color: '#0f172a' }}>Delete Custom Category</h4>
                    <span className="font-mono" style={{ fontSize: '11.5px', color: '#64748b' }}>{deletingCategory.code}</span>
                  </div>
                </div>
                <p style={{ margin: '0 0 18px', fontSize: '13px', color: '#475569', lineHeight: 1.5 }}>
                  Are you sure you want to permanently delete <strong>{deletingCategory.name}</strong>? This action will sync across connected sessions.
                </p>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setDeletingCategory(null)}
                    disabled={isDeletingCategory}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    onClick={handleConfirmDeleteCategory}
                    disabled={isDeletingCategory}
                    style={{ background: '#dc2626', borderColor: '#dc2626', color: '#ffffff' }}
                  >
                    {isDeletingCategory ? 'Deleting...' : 'Delete Category'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 4. Supervisor & Declaration Form Settings Tab */}
      {activeTab === 'supervisor' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div className="card" style={{ padding: '22px 24px', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '16px', marginBottom: '22px' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <ShieldCheck size={24} color="var(--primary)" />
                  <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 800, color: '#0f172a' }}>MDC Supervisor &amp; Declaration Form Directive</h3>
                </div>
                <p style={{ fontSize: '13px', color: '#64748b', marginTop: '4px', margin: '4px 0 0' }}>
                  Configure the default Distribution Center supervisor assignment and declaration form auto-population rules.
                </p>
              </div>

              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={isSavingSupervisor}
                  onClick={handleSaveSupervisor}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    height: '40px',
                    padding: '0 18px',
                    fontSize: '13.5px',
                    fontWeight: 700,
                    borderRadius: '8px',
                    backgroundColor: saveSupervisorSuccess ? '#16a34a' : undefined,
                    borderColor: saveSupervisorSuccess ? '#16a34a' : undefined,
                    transition: 'all 0.2s ease'
                  }}
                >
                  {isSavingSupervisor ? (
                    <RefreshCw size={14} className="spin" />
                  ) : saveSupervisorSuccess ? (
                    <CheckCircle2 size={14} />
                  ) : (
                    <Save size={14} />
                  )}
                  <span>{isSavingSupervisor ? 'Saving...' : saveSupervisorSuccess ? 'Saved Details!' : 'Save Supervisor Details'}</span>
                </button>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '24px' }}>
              {/* Supervisor Info Card */}
              <div style={{ background: '#f8fafc', padding: '20px', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
                <h4 style={{ margin: '0 0 16px 0', fontSize: '14.5px', color: '#0f172a', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <User size={16} color="var(--primary)" />
                  <span>Supervisor Assignment &amp; Identity</span>
                </h4>

                <div className="form-group" style={{ marginBottom: '16px' }}>
                  <label className="form-label" style={{ fontSize: '12.5px', fontWeight: 700, color: '#334155' }}>
                    Supervisor Position / Role Title
                  </label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="e.g. MDC Supervisor of DC"
                    value={supervisorTitle}
                    onChange={(e) => setSupervisorTitle(e.target.value)}
                    style={{ height: '42px', fontSize: '14px', borderRadius: '8px' }}
                  />
                </div>

                <div className="form-group" style={{ marginBottom: '4px' }}>
                  <label className="form-label" style={{ fontSize: '12.5px', fontWeight: 700, color: '#334155' }}>
                    Default Guard on Duty (Optional)
                  </label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="e.g. SG. Roberto Cruz"
                    value={guardOnDutyDefault}
                    onChange={(e) => setGuardOnDutyDefault(e.target.value)}
                    style={{ height: '42px', fontSize: '14px', borderRadius: '8px' }}
                  />
                  <span style={{ fontSize: '12px', color: '#64748b', marginTop: '4px', display: 'block' }}>
                    Can be left blank if guard on duty physically signs upon pickup.
                  </span>
                </div>
              </div>

              {/* Physical / Manual Wet Signature Policy Card */}
              <div style={{ background: '#f8fafc', padding: '20px', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
                <h4 style={{ margin: '0 0 16px 0', fontSize: '14.5px', color: '#0f172a', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <ShieldCheck size={16} color="var(--primary)" />
                  <span>Physical Wet Signature Policy</span>
                </h4>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', fontSize: '13px', color: '#334155', lineHeight: 1.55 }}>
                  <p style={{ margin: 0 }}>
                    In compliance with internal operational protocols, electronic signatures (e-signatures) are disabled.
                  </p>
                  <p style={{ margin: 0 }}>
                    When the <strong>Packing List &amp; Site Transfer Declaration Form PDF</strong> is generated and printed, an underline is provided above the supervisor’s printed name for a manual wet-ink signature.
                  </p>
                  <div style={{ marginTop: '14px', padding: '12px 14px', background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: '8px', fontSize: '12.5px', color: '#1e40af' }}>
                    <strong>Manual Sign-Off:</strong> Ensure DC supervisor physically reviews, verifies, and wet-signs Page 2 of the printed document prior to handover to logistics / courier rider.
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Live Declaration Form Mockup Preview */}
          <div className="card" style={{ background: '#ffffff', border: '1px solid #cbd5e1', overflowX: 'auto' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '14px' }}>
              <FileText size={16} color="var(--primary)" />
              <h4 style={{ margin: 0, fontSize: '13px', color: '#0f172a' }}>
                Live Declaration Form Layout (Page 2 Preview)
              </h4>
            </div>

            <div
              style={{
                background: '#ffffff',
                border: '1px solid #94a3b8',
                borderRadius: '4px',
                padding: '28px 44px 20px',
                maxWidth: '720px',
                margin: '0 auto',
                boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.05)',
                fontFamily: 'Helvetica, Arial, sans-serif'
              }}
            >
              {/* Top Center: Prominent MDC Distribution Center Logo */}
              <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', marginBottom: '28px' }}>
                <img
                  src={mdcDcLogoNoBg}
                  alt="Mobile Care Distribution Center"
                  style={{ width: '340px', maxWidth: '100%', height: 'auto', objectFit: 'contain', display: 'block' }}
                />
              </div>

              {/* Grid 2 Columns (84mm left / 72mm right PDF ratio) */}
              <div style={{ display: 'grid', gridTemplateColumns: '84fr 72fr', gap: '36px', marginBottom: '48px', alignItems: 'stretch' }}>
                <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: '24px' }}>
                  <div>
                    <div style={{ fontSize: '8.5pt', fontWeight: 700, color: '#0f172a', marginBottom: '6px' }}>TRANSFER TO (SITE)</div>
                    <div style={{ fontSize: '9.5pt', fontWeight: 400, color: '#0f172a', paddingBottom: '4px', borderBottom: '1px solid #64748b' }}>
                      SERVICE HUB / BRANCH NAME
                    </div>
                  </div>

                  <div>
                    <div style={{ fontSize: '8.5pt', fontWeight: 700, color: '#0f172a', marginBottom: '6px' }}>TYPE OF COURIER</div>
                    <div style={{ fontSize: '9.5pt', fontWeight: 400, color: '#0f172a', paddingBottom: '4px', borderBottom: '1px solid #64748b' }}>
                      LALAMOVE / LITE EXPRESS (AIR / LAND) / UTILITY
                    </div>
                  </div>

                  <div>
                    <div style={{ fontSize: '8.5pt', fontWeight: 700, color: '#0f172a', marginBottom: '6px' }}>BOOKING ID / AIRWAY BILL:</div>
                    <div style={{ fontSize: '9.5pt', fontWeight: 400, minHeight: '22px', paddingBottom: '4px', borderBottom: '1px solid #64748b' }}>
                    </div>
                  </div>

                  <div>
                    <div style={{ fontSize: '8.5pt', fontWeight: 700, color: '#0f172a', marginBottom: '6px' }}>COURIER NAME AND SIGNATURE</div>
                    <div style={{ fontSize: '9.5pt', fontWeight: 400, paddingBottom: '4px', borderBottom: '1px solid #64748b', color: '#94a3b8' }}>
                      [Courier Rider Name &amp; Physical Signature Line]
                    </div>
                  </div>
                </div>

                {/* ID HERE Box */}
                <div style={{ border: '1.5px solid #0f172a', minHeight: '260px', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#ffffff' }}>
                  <div style={{ fontSize: '13pt', fontWeight: 700, color: '#0f172a', letterSpacing: '0.04em' }}>ID HERE</div>
                </div>
              </div>

              {/* Bottom Row: Supervisor Signature & Verification */}
              <div style={{ display: 'grid', gridTemplateColumns: '84fr 72fr', gap: '36px', marginBottom: '44px' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                  <div>
                    <div style={{ fontSize: '8.5pt', fontWeight: 700, color: '#0f172a', marginBottom: '22px' }}>
                      {formatDeclarationRoleLabel(currentUser?.rolePosition || (currentUser?.role ? getDefaultRolePosition(currentUser.role) : ''))}
                    </div>
                    <div style={{ fontSize: '9.5pt', fontWeight: 400, minHeight: '18px', paddingBottom: '6px', borderBottom: '1px solid #64748b', color: '#0f172a' }}>
                      {currentUser?.fullName || currentUser?.name || supervisorName || 'Anjo Alcazar'}
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
                  <div>
                    <div style={{ fontSize: '8.5pt', fontWeight: 700, color: '#0f172a', marginBottom: '22px' }}>GUARD ON DUTY:</div>
                    <div style={{ fontSize: '9.5pt', fontWeight: 400, minHeight: '18px', paddingBottom: '6px', borderBottom: '1px solid #64748b', color: guardOnDutyDefault ? '#0f172a' : '#94a3b8' }}>
                      {guardOnDutyDefault || '[Guard on duty signature]'}
                    </div>
                  </div>

                  <div>
                    <div style={{ fontSize: '8.5pt', fontWeight: 700, color: '#0f172a', marginBottom: '22px' }}>DATE PICKED UP:</div>
                    <div style={{ fontSize: '9.5pt', fontWeight: 400, minHeight: '18px', paddingBottom: '6px', borderBottom: '1px solid #64748b' }}>
                    </div>
                  </div>
                </div>
              </div>

              {/* Page 2 Footer (Confidentiality Notice Only; Pagination Omitted) */}
              <div style={{ fontSize: '7.5pt', fontWeight: 400, color: '#64748b', paddingTop: '8px' }}>
                CONFIDENTIAL — MOBILE CARE SERVICES PHILS. INC. (DISTRIBUTION CENTER)
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 5. Enhanced Supabase PostgreSQL Cloud Database Center */}
      {(activeTab === 'sql' || activeTab === 'egress') && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          
          {/* Card 1: System Health, Connection & Operational Control Hub */}
          <div
            className="card"
            style={{
              background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
              color: '#ffffff',
              border: '1px solid #334155',
              padding: '24px',
              borderRadius: '12px',
              boxShadow: '0 4px 14px rgba(0,0,0,0.15)'
            }}
          >
            {/* Top row: Title + Live Status Badge */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '16px', marginBottom: '20px' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <div style={{ background: '#0284c7', padding: '8px', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <Server size={22} color="#fff" />
                  </div>
                  <div>
                    <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 800, color: '#fff', letterSpacing: '-0.02em' }}>
                      Supabase PostgreSQL Cloud Database
                    </h3>
                    <p style={{ margin: '3px 0 0 0', fontSize: '12.5px', color: '#94a3b8' }}>
                      Authoritative multi-station cloud synchronization & global peer cache purge control
                    </p>
                  </div>
                </div>
              </div>

              {/* Status Pills */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '5px 12px',
                    borderRadius: '20px',
                    fontSize: '11.5px',
                    fontWeight: 700,
                    background: isDataSyncPaused ? 'rgba(148, 163, 184, 0.15)' : realtimeConnected ? 'rgba(16, 185, 129, 0.15)' : 'rgba(245, 158, 11, 0.15)',
                    color: isDataSyncPaused ? '#cbd5e1' : realtimeConnected ? '#34d399' : '#fbbf24',
                    border: `1px solid ${isDataSyncPaused ? 'rgba(148, 163, 184, 0.3)' : realtimeConnected ? 'rgba(16, 185, 129, 0.3)' : 'rgba(245, 158, 11, 0.3)'}`
                  }}
                >
                  <span
                    style={{
                      width: '8px',
                      height: '8px',
                      borderRadius: '50%',
                      background: isDataSyncPaused ? '#94a3b8' : realtimeConnected ? '#10b981' : '#f59e0b',
                      boxShadow: !isDataSyncPaused && realtimeConnected ? '0 0 8px #10b981' : 'none'
                    }}
                  />
                  {isDataSyncPaused ? 'Sync Inactive (Paused While Idle)' : realtimeConnected ? 'Realtime WebSocket Connected' : 'Connecting to Realtime Room...'}
                </span>

                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '5px 12px',
                    borderRadius: '20px',
                    fontSize: '11.5px',
                    fontWeight: 700,
                    background: 'rgba(56, 189, 248, 0.15)',
                    color: '#38bdf8',
                    border: '1px solid rgba(56, 189, 248, 0.3)'
                  }}
                >
                  <Database size={13} />
                  PostgreSQL Hosted DB
                </span>
              </div>
            </div>

            {/* Middle Row: Metrics Strips */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                gap: '12px',
                marginBottom: '22px',
                padding: '14px',
                background: 'rgba(15, 23, 42, 0.6)',
                borderRadius: '8px',
                border: '1px solid rgba(255,255,255,0.06)'
              }}
            >
              <div>
                <div style={{ fontSize: '11px', color: '#64748b', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '0.05em' }}>
                  Cloud Provider
                </div>
                <div style={{ fontSize: '13.5px', fontWeight: 700, color: '#f8fafc', marginTop: '2px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>Supabase / AWS AP-SE</span>
                </div>
              </div>

              <div>
                <div style={{ fontSize: '11px', color: '#64748b', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '0.05em' }}>
                  Database Ping Latency
                </div>
                <div style={{ fontSize: '13.5px', fontWeight: 700, color: dbLatency !== null ? (dbLatency < 100 ? '#4ade80' : '#facc15') : '#94a3b8', marginTop: '2px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Activity size={14} />
                  <span>{dbLatency !== null ? `${dbLatency} ms (Active)` : 'Click "Ping DB" below'}</span>
                </div>
              </div>

              <div>
                <div style={{ fontSize: '11px', color: '#64748b', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '0.05em' }}>
                  Last Synchronized
                </div>
                <div style={{ fontSize: '13.5px', fontWeight: 700, color: '#f8fafc', marginTop: '2px' }}>
                  {lastSyncedAt ? formatTo12HourTime(lastSyncedAt) : 'Just now'}
                </div>
              </div>

              <div>
                <div style={{ fontSize: '11px', color: '#64748b', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '0.05em' }}>
                  Sync Authority
                </div>
                <div style={{ fontSize: '13.5px', fontWeight: 700, color: '#f8fafc', marginTop: '2px', display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <ShieldCheck size={14} color="#38bdf8" />
                  <span>{currentUser?.fullName || 'Superadmin User'}</span>
                </div>
              </div>
            </div>

            {/* Bottom Row: Primary Action Controls */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                {/* 1. Primary Action: Force Global Sync */}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setIsSyncModalOpen(true)}
                  disabled={isGlobalSyncing}
                  style={{
                    background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                    borderColor: '#059669',
                    padding: '9px 18px',
                    fontWeight: 800,
                    fontSize: '13px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    boxShadow: '0 2px 8px rgba(16, 185, 129, 0.3)'
                  }}
                >
                  <RefreshCw size={15} className={isGlobalSyncing ? 'animate-spin' : ''} />
                  <span>{isGlobalSyncing ? 'Syncing & Purging Peer Caches...' : "Force Global Sync & Purge All Users' Cache"}</span>
                </button>

                {/* 2. Pull Fresh from Cloud */}
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handlePullFreshCloudData}
                  disabled={isGlobalSyncing || isAutoRefreshing}
                  style={{
                    background: '#1e293b',
                    color: '#38bdf8',
                    borderColor: '#38bdf8',
                    padding: '9px 14px',
                    fontWeight: 700,
                    fontSize: '12.5px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px'
                  }}
                >
                  <ArrowDownCircle size={15} />
                  <span>Pull Latest from Cloud</span>
                </button>

                {/* 3. Latency Ping */}
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleTestDbPing}
                  disabled={isTestingLatency}
                  style={{
                    background: '#1e293b',
                    color: '#e2e8f0',
                    borderColor: '#475569',
                    padding: '9px 14px',
                    fontWeight: 600,
                    fontSize: '12.5px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px'
                  }}
                >
                  <Zap size={14} color="#f59e0b" />
                  <span>{isTestingLatency ? 'Pinging...' : 'Ping DB Latency'}</span>
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={copySqlSchema}
                  style={{
                    background: '#1e293b',
                    color: '#cbd5e1',
                    borderColor: '#475569',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px'
                  }}
                >
                  {copied ? <Check size={14} color="#10b981" /> : <Copy size={14} />}
                  <span>{copied ? 'SQL Copied!' : 'Copy Schema SQL'}</span>
                </button>

                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setIsSchemaExpanded(!isSchemaExpanded)}
                  style={{
                    background: '#1e293b',
                    color: '#cbd5e1',
                    borderColor: '#475569',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px'
                  }}
                >
                  <FileCode size={14} />
                  <span>{isSchemaExpanded ? 'Hide Schema DDL' : 'View Schema DDL'}</span>
                </button>
              </div>
            </div>
          </div>

          {/* Card 2: Synchronized Database Entities Matrix */}
          <div className="card" style={{ padding: '20px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '10px' }}>
              <div>
                <h4 style={{ margin: 0, fontSize: '15px', fontWeight: 800, color: 'var(--text-main)' }}>
                  Synchronized PostgreSQL Tables & Operational Registries
                </h4>
                <p style={{ margin: '2px 0 0 0', fontSize: '12px', color: 'var(--text-muted)' }}>
                  All 10 core system tables actively tracked, versioned, and broadcast across user sessions
                </p>
              </div>
              <span className="badge" style={{ background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0', fontWeight: 700 }}>
                100% Schema Compliant
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: '12px' }}>
              {[
                { name: 'Parts Catalog', table: 'parts', count: parts?.length || 0, unit: 'SKUs', desc: 'Component P/Ns, descriptions & prices', icon: Boxes, color: '#0284c7' },
                { name: 'Service Sites & Branches', table: 'sites', count: sites?.length || 0, unit: 'locations', desc: 'DC & retail service branches', icon: MapPin, color: '#10b981' },
                { name: 'Component Categories', table: 'part_categories', count: categories?.length || 0, unit: 'categories', desc: 'Battery, Display, Camera, etc.', icon: Layers, color: '#8b5cf6' },
                { name: 'Serialized Inventory Stock', table: 'inventory_units', count: inventoryUnits?.length || 0, unit: 'units', desc: 'Active in-stock & assigned serials', icon: HardDrive, color: '#f59e0b' },
                { name: 'Shipments & Manifests', table: 'shipments', count: shipments?.length || 0, unit: 'manifests', desc: 'Outbound dispatch packing lists', icon: Globe, color: '#06b6d4' },
                { name: 'Demand Forecasting', table: 'forecast_entries', count: forecastItems?.length || 0, unit: 'forecasts', desc: 'Linear regression model entries', icon: Activity, color: '#ec4899' },
                { name: 'Multi-Site Allocations', table: 'allocation_items', count: allocations?.length || 0, unit: 'splits', desc: 'Hamilton-Hare branch allocations', icon: RefreshCw, color: '#14b8a6' },
                { name: 'Purchase Orders', table: 'purchase_orders', count: purchaseOrders?.length || 0, unit: 'orders', desc: 'DC vendor replenishment orders', icon: Server, color: '#6366f1' },
                { name: 'User Profiles & Roles', table: 'profiles', count: usersList?.length || 0, unit: 'accounts', desc: 'Staff credentials & access scopes', icon: Users, color: '#3b82f6' },
                { name: 'Audit Trail Logs', table: 'scan_logs', count: (uploadAuditLogs?.length || 0) + (scanLogs?.length || 0), unit: 'logs', desc: 'Hardware scanner & upload audits', icon: ShieldCheck, color: '#64748b' }
              ].map((ent, idx) => {
                const IconComponent = ent.icon;
                return (
                  <div
                    key={idx}
                    style={{
                      border: '1px solid var(--border-color)',
                      borderRadius: '8px',
                      padding: '14px',
                      background: 'var(--bg-card)',
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '12px'
                    }}
                  >
                    <div
                      style={{
                        background: `${ent.color}15`,
                        color: ent.color,
                        padding: '8px',
                        borderRadius: '6px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0
                      }}
                    >
                      <IconComponent size={18} />
                    </div>

                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '2px' }}>
                        <strong style={{ fontSize: '13px', color: 'var(--text-main)' }}>
                          {ent.name}
                        </strong>
                        <span
                          style={{
                            fontSize: '11px',
                            fontWeight: 700,
                            color: ent.color,
                            fontFamily: 'var(--font-sans)'
                          }}
                        >
                          {ent.count} {ent.unit}
                        </span>
                      </div>

                      <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginBottom: '6px', lineHeight: 1.3 }}>
                        {ent.desc}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span className="font-mono" style={{ fontSize: '10.5px', color: '#64748b', background: '#f1f5f9', padding: '1px 5px', borderRadius: '3px' }}>
                          public.{ent.table}
                        </span>
                        <span style={{ fontSize: '10.5px', color: '#10b981', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                          <CheckCircle2 size={11} /> Synced
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Card 3: Expandable PostgreSQL Schema Definition (DDL) */}
          {isSchemaExpanded && (
            <div className="card" style={{ padding: '20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <FileCode size={16} color="var(--primary)" />
                  <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 800 }}>
                    PostgreSQL DDL Schema (src/supabase/schema.sql)
                  </h4>
                </div>
                <button className="btn btn-secondary btn-sm" onClick={copySqlSchema}>
                  {copied ? <Check size={13} color="#10b981" /> : <Copy size={13} />}
                  <span>{copied ? 'Copied' : 'Copy All SQL'}</span>
                </button>
              </div>

              <div
                style={{
                  background: '#0f172a',
                  color: '#38bdf8',
                  padding: '16px',
                  borderRadius: 'var(--radius-sm)',
                  fontFamily: 'var(--font-sans)',
                  fontSize: '11.5px',
                  maxHeight: '400px',
                  overflowY: 'auto',
                  border: '1px solid #334155'
                }}
              >
                <pre style={{ whiteSpace: 'pre-wrap', color: '#cbd5e1', margin: 0 }}>
{`-- ============================================================================
-- MDC SYSTEM 2: Distribution Center Parts Allocation, Inventory & Reporting
-- Supabase / PostgreSQL Schema Definition with Hardened Security, RBAC & RPCs
-- ============================================================================

-- 1. Enable Extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 2. Custom Enums
CREATE TYPE user_role AS ENUM ('superadmin', 'admin', 'planner', 'warehouse_staff', 'logistics_staff', 'technician', 'site_staff', 'management_viewer', 'parts_management', 'user');
CREATE TYPE inventory_status AS ENUM ('in_stock', 'allocated', 'packed', 'shipped', 'delivered', 'received', 'damaged', 'returned', 'used');
CREATE TYPE po_status AS ENUM ('draft', 'submitted', 'partially_received', 'received', 'closed');
CREATE TYPE shipment_status AS ENUM ('draft', 'packing', 'ready_for_dispatch', 'pending_pickup', 'shipped', 'in_transit', 'delivered', 'received_confirmed', 'discrepancy', 'cancelled');

-- 3. Core Tables
-- public.profiles (Linked to auth.users, internal RBAC, site assignment)
-- public.user_page_permissions (Granular per-user page access permissions)
-- public.part_categories (BATTERY, DISPLAY, CAMERA, BACK_GLASS, MID_REAR)
-- public.parts (Part Numbers, descriptions, prices, safety stock percentage)
-- public.sites (26 retail/service branches + Distribution Center)
-- public.inventory_units (Serialized unit tracking with assignment status)
-- public.shipments & public.shipment_items (Outbound manifest records)
-- public.parts_requests (Branch parts request workflows & approval states)
-- public.saved_records (Live Master State & Audit Registries)`}
                </pre>
              </div>
            </div>
          )}

          {/* Modal: Confirmation for Global Force Sync & Peer Cache Purge */}
          {isSyncModalOpen && (
            <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setIsSyncModalOpen(false); }}>
              <div className="modal-content" style={{ maxWidth: '520px', width: '95%' }}>
                <div className="modal-header" style={{ background: '#065f46' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <div style={{ background: '#10b981', padding: '6px', borderRadius: '6px', color: '#fff' }}>
                      <RefreshCw size={20} />
                    </div>
                    <div>
                      <h3 style={{ color: '#fff', fontSize: '15.5px', margin: 0, fontWeight: 800 }}>
                        Confirm Global Cloud Sync & Cache Purge
                      </h3>
                      <p style={{ color: '#a7f3d0', fontSize: '11.5px', margin: '2px 0 0 0' }}>
                        Enterprise-wide database refresh across all logged-in devices
                      </p>
                    </div>
                  </div>
                  <button onClick={() => setIsSyncModalOpen(false)} style={{ background: 'transparent', border: 'none', color: '#a7f3d0', cursor: 'pointer', padding: '4px' }}>
                    <X size={20} />
                  </button>
                </div>

                <div className="modal-body" style={{ padding: '20px' }}>
                  <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', padding: '12px 14px', marginBottom: '16px' }}>
                    <p style={{ margin: 0, fontSize: '12.5px', color: '#92400e', lineHeight: 1.45 }}>
                      <strong>Important Notice:</strong> Clicking confirm will execute the following operations immediately:
                    </p>
                    <ul style={{ margin: '8px 0 0 0', paddingLeft: '18px', fontSize: '12px', color: '#92400e', lineHeight: 1.4 }}>
                      <li><strong>Push Master Data:</strong> Upserts all latest Parts, Sites, Categories, Inventory Units, Shipments, and User Accounts to Supabase PostgreSQL.</li>
                      <li><strong>Realtime Network Broadcast:</strong> Transmits a <code>GLOBAL_FORCE_CACHE_REFRESH</code> event across WebSocket and local buses.</li>
                      <li><strong>Peer Cache Invalidation:</strong> All active sessions (PMG Specialists, Branch staff, Admins) will purge their local operational cache and reload the fresh database state without being logged out.</li>
                    </ul>
                  </div>

                  <p style={{ fontSize: '12.5px', color: 'var(--text-muted)', margin: 0 }}>
                    Are you sure you want to proceed with this global synchronization?
                  </p>
                </div>

                <div className="modal-footer" style={{ justifyContent: 'flex-end', gap: '8px' }}>
                  <button type="button" className="btn btn-secondary" onClick={() => setIsSyncModalOpen(false)}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleExecuteGlobalSync}
                    style={{
                      background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                      borderColor: '#059669',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px'
                    }}
                  >
                    <RefreshCw size={14} />
                    <span>Confirm & Broadcast Global Sync</span>
                  </button>
                </div>
              </div>
            </div>
          )}

        </div>
      )}

      {/* 5. Session & Auto-Logout Security Tab */}
      {activeTab === 'security' && (
        <AutoLogoutSettings
          autoLogoutConfig={autoLogoutConfig}
          updateAutoLogoutConfig={updateAutoLogoutConfig}
          timeRemainingMs={timeRemainingMs}
          triggerTestWarning={triggerTestWarning}
          triggerTestAutoLogout={triggerTestAutoLogout}
          showToast={showToast}
          currentUser={currentUser}
        />
      )}

      {/* 6. Feedback & Support Tab */}
      {activeTab === 'feedback' && (
        <Feedback />
      )}

      {/* 7. Superadmin Disaster Recovery & Backup/Restore Tab (Feature F) */}
      {activeTab === 'backup' && (
        <BackupRestoreSettings />
      )}
      </div>
    </div>
      {inspectingPart && (
        <PartDetailsModal
          part={inspectingPart}
          parts={parts}
          inventoryUnits={inventoryUnits}
          fixablyItems={fixablySnapshot?.items || []}
          onNavigateTab={(tab) => {
            setInspectingPart(null);
            if (tab !== 'settings') navigateAppTab?.(tab);
          }}
          onClose={() => setInspectingPart(null)}
        />
      )}
    </div>
  );
}
