import React, { useState, useEffect, useMemo } from 'react';
import { db } from './firebase';
import {
  collection,
  doc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot
} from 'firebase/firestore';

// Firestoreコレクション名
const STAFF_COLLECTION = 'staffMaster';
const OFFICE_COLLECTION = 'offices';
const SHIFT_COLLECTION = 'shifts';

// ============================================
// 定数定義
// ============================================

const QUALIFICATIONS = [
  '児童指導員（5年以上）',
  '児童指導員（5年未満）',
  '保育士',
  '社会福祉士',
  '介護福祉士',
  '精神保健福祉士',
  '公認心理師',
  '理学療法士',
  '作業療法士',
  '言語聴覚士',
  '看護師',
  '准看護師',
  '心理指導担当職員'
];

const ROLES = [
  '管理者',
  '管理者兼児発管',
  '管理者兼保育士',
  '管理者兼専門職',
  '児発管',
  '児童指導員',
  '保育士',
  '指導員',
  '専門職',
  '管理者兼児童指導員',
  'なし（ドライバー専従）'
];

const EMPLOYMENT_TYPES = [
  { id: 'fulltime_dedicated', label: '常勤専従', isFullTime: true, isDedicated: true },
  { id: 'fulltime_concurrent', label: '常勤兼務', isFullTime: true, isDedicated: false },
  { id: 'parttime_dedicated', label: '非常勤専従', isFullTime: false, isDedicated: true },
  { id: 'parttime_concurrent', label: '非常勤兼務', isFullTime: false, isDedicated: false }
];

// 直接支援員としてカウント可能な資格（児童指導員、保育士、機能訓練担当職員、看護職員）
const COUNTABLE_QUALIFICATIONS = [
  '児童指導員（5年以上）', '児童指導員（5年未満）', '保育士',
  '理学療法士', '作業療法士', '言語聴覚士', '看護師', '准看護師'
];

// 半数ルール対象（児童指導員または保育士）
const JIHOIKU_QUALIFICATIONS = ['児童指導員（5年以上）', '児童指導員（5年未満）', '保育士'];

// 福祉専門職員加算の対象資格
const WELFARE_PROFESSIONAL_QUALIFICATIONS = ['社会福祉士', '介護福祉士', '精神保健福祉士', '公認心理師'];

// PT等（加配加算Ⅰ対象）
const PT_ETC_QUALIFICATIONS = ['理学療法士', '作業療法士', '言語聴覚士', '心理指導担当職員', '看護師', '准看護師'];

// 加配加算単位（令和6年度改定）
const KAHAI_UNITS = {
  'A_常勤専従_5年以上': 187,
  'A_常勤専従_5年未満': 152,
  'A_常勤換算_5年以上': 123,
  'A_常勤換算_5年未満': 107,
  'B_常勤専従_5年以上': 155,
  'B_常勤専従_5年未満': 123,
  'B_常勤換算_5年以上': 103,
  'B_常勤換算_5年未満': 82,
  'C_常勤専従_5年以上': 75,
  'C_常勤専従_5年未満': 59,
  'C_常勤換算_5年以上': 49,
  'C_常勤換算_5年未満': 43
};

// ============================================
// ユーティリティ関数
// ============================================

const hasQualification = (staffQualifications, targetQualifications) => {
  if (!staffQualifications || !Array.isArray(staffQualifications)) return false;
  return staffQualifications.some(q => targetQualifications.includes(q));
};

const getRequiredDirectStaffCount = (childCount) => {
  if (childCount <= 10) return 2;
  return 2 + Math.ceil((childCount - 10) / 5);
};

const isManager = (role) => ['管理者', '管理者兼児発管', '管理者兼児童指導員', '管理者兼専門職', '管理者兼保育士'].includes(role);
const isJihatsukanri = (role) => ['児発管', '管理者兼児発管'].includes(role);
const isDirectStaff = (role) => ['児童指導員', '保育士', '指導員', '専門職', '管理者兼児童指導員', '管理者兼専門職', '管理者兼保育士'].includes(role);
const isPartTimeEmployment = (employmentType) => typeof employmentType === 'string' && employmentType.startsWith('parttime_');
const normalizeName = (name) => (name || '').replace(/\s+/g, '').trim();
const canAssignToMultipleOffices = ({ role, employmentType }) => isManager(role) || isPartTimeEmployment(employmentType);

const calculateFTE = (monthlyHours, weeklyStandardHours, isFullTime, isDedicated) => {
  if (isFullTime && isDedicated) return 1.0;
  const standardHours = Math.max(32, weeklyStandardHours || 40);
  const monthlyStandard = standardHours * 4;
  const fte = monthlyHours / monthlyStandard;
  return Math.floor(Math.min(1.0, fte) * 10) / 10;
};

// ============================================
// 最低人員配置基準チェック
// ============================================

const checkMinimumStaffRequirement = ({ workingStaff, childCount }) => {
  const result = {
    passed: false,
    details: {
      manager: { required: 1, actual: 0, passed: false },
      jihatsukanri: { required: 1, actual: 0, passed: false, message: '' },
      directStaff: { required: 0, actual: 0, passed: false },
      halfRule: { required: 0, actual: 0, passed: false },
      fullTimeRule: { required: 1, actual: 0, passed: false }
    },
    errors: []
  };

  // 管理者チェック
  const managers = workingStaff.filter(s => isManager(s.role));
  result.details.manager.actual = managers.length;
  result.details.manager.passed = managers.length >= 1;
  if (!result.details.manager.passed) result.errors.push('管理者が配置されていません');

  // 児発管チェック（常勤かつ専任）
  const jihatsukanri = workingStaff.filter(s => isJihatsukanri(s.role));
  const qualifiedJihatsukanri = jihatsukanri.filter(s => s.isFullTime && s.assignmentType === 'dedicated');
  result.details.jihatsukanri.actual = qualifiedJihatsukanri.length;
  result.details.jihatsukanri.passed = qualifiedJihatsukanri.length >= 1;

  if (jihatsukanri.length === 0) {
    result.details.jihatsukanri.message = '児発管が配置されていません';
    result.errors.push(result.details.jihatsukanri.message);
  } else if (qualifiedJihatsukanri.length === 0) {
    const nonFullTime = jihatsukanri.filter(s => !s.isFullTime);
    result.details.jihatsukanri.message = nonFullTime.length > 0
      ? '児発管が常勤ではありません'
      : '児発管が専任ではありません';
    result.errors.push(result.details.jihatsukanri.message);
  }

  // 直接支援員チェック
  const requiredCount = getRequiredDirectStaffCount(childCount);
  result.details.directStaff.required = requiredCount;

  const directStaff = workingStaff.filter(s =>
    isDirectStaff(s.role) && hasQualification(s.qualifications, COUNTABLE_QUALIFICATIONS)
  );
  result.details.directStaff.actual = directStaff.length;
  result.details.directStaff.passed = directStaff.length >= requiredCount;
  if (!result.details.directStaff.passed) {
    result.errors.push(`直接支援員不足（必要: ${requiredCount}名、現在: ${directStaff.length}名）`);
  }

  // 半数ルール
  const jihoikuStaff = directStaff.filter(s => hasQualification(s.qualifications, JIHOIKU_QUALIFICATIONS));
  const requiredJihoiku = Math.ceil(directStaff.length / 2);
  result.details.halfRule.required = requiredJihoiku;
  result.details.halfRule.actual = jihoikuStaff.length;
  result.details.halfRule.passed = directStaff.length === 0 || jihoikuStaff.length >= requiredJihoiku;
  if (!result.details.halfRule.passed) {
    result.errors.push(`半数ルール違反（児指/保育士 必要: ${requiredJihoiku}名、現在: ${jihoikuStaff.length}名）`);
  }

  // 常勤要件
  const fullTimeJihoiku = jihoikuStaff.filter(s => s.isFullTime);
  result.details.fullTimeRule.actual = fullTimeJihoiku.length;
  result.details.fullTimeRule.passed = fullTimeJihoiku.length >= 1;
  if (!result.details.fullTimeRule.passed && directStaff.length > 0) {
    result.errors.push('児指/保育士のうち1名以上は常勤が必要');
  }

  result.passed =
    result.details.manager.passed &&
    result.details.jihatsukanri.passed &&
    result.details.directStaff.passed &&
    result.details.halfRule.passed &&
    result.details.fullTimeRule.passed;

  return result;
};

// ============================================
// 福祉専門職員配置等加算チェック
// ============================================

const checkWelfareProfessionalBonus = (allStaff, weeklyStandardHours) => {
  // 分母: 常勤の直接処遇職員（児童指導員、保育士、障害福祉サービス経験者）
  const denominator = allStaff.filter(s =>
    s.isFullTime &&
    isDirectStaff(s.role) &&
    (hasQualification(s.qualifications, JIHOIKU_QUALIFICATIONS) || s.hasWelfareExperience)
  );

  const denominatorCount = denominator.length;
  if (denominatorCount === 0) {
    return { eligible: false, level: null, units: 0, details: { denominatorCount: 0, qualifiedCount: 0, qualifiedRatio: 0 }, message: '常勤の直接処遇職員がいません' };
  }

  // 有資格者数
  const qualifiedStaff = denominator.filter(s =>
    hasQualification(s.qualifications, WELFARE_PROFESSIONAL_QUALIFICATIONS)
  );
  const qualifiedRatio = qualifiedStaff.length / denominatorCount;

  // 常勤割合・勤続3年以上の割合（全直接処遇職員ベース）
  const allDirectStaff = allStaff.filter(s => isDirectStaff(s.role));
  const fullTimeRatio = allDirectStaff.length > 0
    ? allDirectStaff.filter(s => s.isFullTime).length / allDirectStaff.length
    : 0;
  const threeYearRatio = allDirectStaff.length > 0
    ? allDirectStaff.filter(s => (s.yearsOfService || 0) >= 3).length / allDirectStaff.length
    : 0;

  const details = {
    denominatorCount,
    qualifiedCount: qualifiedStaff.length,
    qualifiedRatio: Math.round(qualifiedRatio * 100),
    fullTimeRatio: Math.round(fullTimeRatio * 100),
    threeYearRatio: Math.round(threeYearRatio * 100)
  };

  if (qualifiedRatio >= 0.35) return { eligible: true, level: 'Ⅰ', units: 15, details };
  if (qualifiedRatio >= 0.25) return { eligible: true, level: 'Ⅱ', units: 10, details };
  if (fullTimeRatio >= 0.75 || threeYearRatio >= 0.30) return { eligible: true, level: 'Ⅲ', units: 6, details };

  return { eligible: false, level: null, units: 0, details };
};

// ============================================
// 児童指導員等加配加算チェック
// ============================================

const classifyKahaiStaff = (staff) => {
  const qualifications = staff.qualifications || [];
  const isPTetc = hasQualification(qualifications, PT_ETC_QUALIFICATIONS);
  const isJihoiku = hasQualification(qualifications, JIHOIKU_QUALIFICATIONS);

  if (!isPTetc && !isJihoiku) return null;

  const type = isPTetc ? 'PT等' : '児指等';
  const unitCategory = isPTetc ? 'A' : (staff.role === '保育士' ? 'C' : 'B');
  const isFullTimeDedicated = staff.isFullTime && staff.employmentDedicated;
  const employmentType = isFullTimeDedicated ? '常勤専従' : '常勤換算';
  const has5YearsExp = qualifications.includes('児童指導員（5年以上）');
  const experience = has5YearsExp ? '5年以上' : '5年未満';
  const unitKey = `${unitCategory}_${employmentType}_${experience}`;

  return {
    type,
    unitCategory,
    employmentType,
    experience,
    units: KAHAI_UNITS[unitKey] || 0,
    unitKey
  };
};

const checkKahaiBonus = ({ workingStaff, childCount, weeklyStandardHours }) => {
  const minimumCheck = checkMinimumStaffRequirement({ workingStaff, childCount });

  if (!minimumCheck.passed) {
    return { eligible: false, message: '最低人員配置基準を満たしていないため算定不可', details: { totalFTE: 0 } };
  }

  const requiredCount = getRequiredDirectStaffCount(childCount);
  const directStaff = workingStaff.filter(s =>
    isDirectStaff(s.role) && hasQualification(s.qualifications, COUNTABLE_QUALIFICATIONS)
  );

  if (directStaff.length <= requiredCount) {
    return { eligible: false, message: '基準人員を超える配置がありません', details: { requiredCount, actualCount: directStaff.length, extraCount: 0, totalFTE: 0 } };
  }

  const extraStaff = directStaff.slice(requiredCount);
  let totalFTE = 0;
  const kahaiDetails = extraStaff.map(s => {
    const fte = calculateFTE(s.monthlyHours || 160, weeklyStandardHours, s.isFullTime, s.employmentDedicated);
    totalFTE += fte;
    return { name: s.name, fte, classification: classifyKahaiStaff(s) };
  });

  if (totalFTE < 1.0) {
    return { eligible: false, message: `加配の常勤換算が1.0未満（現在: ${totalFTE.toFixed(1)}）`, details: { requiredCount, actualCount: directStaff.length, extraCount: extraStaff.length, totalFTE, kahaiDetails } };
  }

  const validClassifications = kahaiDetails.filter(d => d.classification);
  if (validClassifications.length === 0) {
    return { eligible: false, message: '加配対象となる資格を持つ職員がいません', details: { totalFTE, kahaiDetails } };
  }

  const maxUnits = Math.max(...validClassifications.map(d => d.classification?.units || 0));
  const topClassification = validClassifications.find(d => d.classification?.units === maxUnits)?.classification;

  return { eligible: true, units: maxUnits, classification: topClassification, details: { requiredCount, actualCount: directStaff.length, extraCount: extraStaff.length, totalFTE, kahaiDetails } };
};

// ============================================
// メインコンポーネント
// ============================================

export default function HoukagoDayServiceStaffChecker() {
  const [activeTab, setActiveTab] = useState('shift');
  const [loading, setLoading] = useState(true);

  // 職員マスタ（Firestoreから取得）
  const [staffList, setStaffList] = useState([]);

  // 事業所（Firestoreから取得）
  const [offices, setOffices] = useState([]);

  // シフト（Firestoreから取得）
  const [shifts, setShifts] = useState({});
  const [monthConfigs, setMonthConfigs] = useState({});

  // 現在の月
  const currentMonth = (() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  })();

  const [selectedOfficeId, setSelectedOfficeId] = useState(null);
  const [selectedMonth, setSelectedMonth] = useState(currentMonth);
  const [childCount, setChildCount] = useState(10);

  // モーダル
  const [showStaffModal, setShowStaffModal] = useState(false);
  const [showOfficeModal, setShowOfficeModal] = useState(false);
  const [showAssignModal, setShowAssignModal] = useState(false);
  const [editingStaff, setEditingStaff] = useState(null);
  const [editingOffice, setEditingOffice] = useState(null);

  const [staffForm, setStaffForm] = useState({
    name: '', qualifications: [], employmentType: 'fulltime_dedicated', yearsOfService: 0, hasWelfareExperience: false, isDriver: false
  });

  const [officeForm, setOfficeForm] = useState({ name: '', weeklyStandardHours: 40 });
  const [assignForm, setAssignForm] = useState({ staffId: '', role: '指導員', assignmentType: 'dedicated' });

  // ============================================
  // Firestore リアルタイム同期
  // ============================================

  // 職員マスタ & 事業所の同期
  useEffect(() => {
    setLoading(true);

    // 職員マスタの監視
    const unsubStaff = onSnapshot(collection(db, STAFF_COLLECTION), (snapshot) => {
      const data = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      setStaffList(data);
    }, (error) => {
      console.error('Error fetching staff:', error);
    });

    // 事業所の監視
    const unsubOffice = onSnapshot(collection(db, OFFICE_COLLECTION), (snapshot) => {
      const data = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      setOffices(data);
      // 初回で事業所があれば最初のものを選択
      if (data.length > 0 && !selectedOfficeId) {
        setSelectedOfficeId(data[0].id);
      }
      setLoading(false);
    }, (error) => {
      console.error('Error fetching offices:', error);
      setLoading(false);
    });

    return () => {
      unsubStaff();
      unsubOffice();
    };
  }, []);

  // シフトの同期（事業所と月が変わったら再取得）
  useEffect(() => {
    if (!selectedOfficeId || !selectedMonth) return;

    const shiftDocId = `${selectedOfficeId}_${selectedMonth}`;
    const unsub = onSnapshot(doc(db, SHIFT_COLLECTION, shiftDocId), (snapshot) => {
      if (snapshot.exists()) {
        const snapData = snapshot.data();
        setShifts(prev => ({
          ...prev,
          [shiftDocId]: snapData.data || {}
        }));
        setMonthConfigs(prev => ({
          ...prev,
          [shiftDocId]: {
            assignments: snapData.monthlyAssignments || [],
            locked: !!snapData.locked,
            lockedAt: snapData.lockedAt || null
          }
        }));
      } else {
        setShifts(prev => ({
          ...prev,
          [shiftDocId]: {}
        }));
        setMonthConfigs(prev => ({
          ...prev,
          [shiftDocId]: { assignments: [], locked: false, lockedAt: null }
        }));
      }
    }, (error) => {
      console.error('Error fetching shifts:', error);
    });

    return () => unsub();
  }, [selectedOfficeId, selectedMonth]);

  // 全事業所のシフトを取得（重複チェック用）
  useEffect(() => {
    if (!selectedMonth || offices.length === 0) return;

    const unsubscribes = offices.map(office => {
      const shiftDocId = `${office.id}_${selectedMonth}`;
      return onSnapshot(doc(db, SHIFT_COLLECTION, shiftDocId), (snapshot) => {
        if (snapshot.exists()) {
          const snapData = snapshot.data();
          setShifts(prev => ({
            ...prev,
            [shiftDocId]: snapData.data || {}
          }));
          setMonthConfigs(prev => ({
            ...prev,
            [shiftDocId]: {
              assignments: snapData.monthlyAssignments || [],
              locked: !!snapData.locked,
              lockedAt: snapData.lockedAt || null
            }
          }));
        }
      });
    });

    return () => unsubscribes.forEach(unsub => unsub());
  }, [selectedMonth, offices]);

  const selectedOffice = offices.find(o => o.id === selectedOfficeId);
  const shiftKey = `${selectedOfficeId}_${selectedMonth}`;
  const currentShifts = shifts[shiftKey] || {};
  const currentMonthConfig = monthConfigs[shiftKey] || { assignments: [], locked: false, lockedAt: null };
  const isMonthLocked = !!currentMonthConfig.locked;

  // ============================================
  // ヘルパー関数
  // ============================================

  const getDaysInMonth = () => {
    const [year, month] = selectedMonth.split('-').map(Number);
    return new Date(year, month, 0).getDate();
  };

  const getDayOfWeek = (day) => {
    const [year, month] = selectedMonth.split('-').map(Number);
    return ['日', '月', '火', '水', '木', '金', '土'][new Date(year, month - 1, day).getDay()];
  };

  const isWeekend = (day) => {
    const [year, month] = selectedMonth.split('-').map(Number);
    const dow = new Date(year, month - 1, day).getDay();
    return dow === 0 || dow === 6;
  };

  const buildDefaultMonthlyAssignments = (officeId) => {
    const office = offices.find(o => o.id === officeId);
    if (!office) return [];
    return (office.assignments || []).map((assignment) => {
      const staff = staffList.find(s => s.id === assignment.staffId);
      return {
        staffId: assignment.staffId,
        role: assignment.role,
        assignmentType: assignment.assignmentType,
        employmentType: staff?.employmentType || 'fulltime_dedicated'
      };
    });
  };

  const getMonthlyAssignments = (officeId) => {
    const configKey = `${officeId}_${selectedMonth}`;
    const baseAssignments = buildDefaultMonthlyAssignments(officeId);
    const savedAssignments = monthConfigs[configKey]?.assignments || [];
    if (savedAssignments.length === 0) return baseAssignments;

    const savedMap = new Map(savedAssignments.map(a => [a.staffId, a]));
    return baseAssignments.map((assignment) => ({
      ...assignment,
      ...(savedMap.get(assignment.staffId) || {})
    }));
  };

  const saveShiftDocument = async (officeId, month, partial = {}) => {
    const key = `${officeId}_${month}`;
    const existingConfig = monthConfigs[key] || {};
    await setDoc(doc(db, SHIFT_COLLECTION, key), {
      officeId,
      month,
      data: partial.data ?? (shifts[key] || {}),
      monthlyAssignments: partial.monthlyAssignments ?? existingConfig.assignments ?? getMonthlyAssignments(officeId),
      locked: partial.locked ?? existingConfig.locked ?? false,
      lockedAt: partial.lockedAt ?? existingConfig.lockedAt ?? null
    });
  };

  const getAssignedStaff = (office) => {
    if (!office) return [];
    const monthlyAssignments = getMonthlyAssignments(office.id);
    return monthlyAssignments.map(assignment => {
      const staff = staffList.find(s => s.id === assignment.staffId);
      if (!staff) return null;
      const effectiveEmploymentType = assignment.employmentType || staff.employmentType;
      const empType = EMPLOYMENT_TYPES.find(e => e.id === effectiveEmploymentType) || EMPLOYMENT_TYPES[0];
      return {
        ...staff,
        employmentType: effectiveEmploymentType,
        role: assignment.role,
        assignmentType: assignment.assignmentType,
        isFullTime: empType.isFullTime,
        employmentDedicated: empType.isDedicated
      };
    }).filter(Boolean);
  };

  const getAssignedOfficesForStaff = (staffId) => {
    return offices.filter(office =>
      (office.assignments || []).some(assignment => assignment.staffId === staffId)
    );
  };

  const getOtherOfficeShiftsForStaff = (staffId, dateKey, excludeOfficeId) => {
    const otherOffices = [];
    offices.forEach(office => {
      if (office.id === excludeOfficeId) return;
      const officeShiftKey = `${office.id}_${selectedMonth}`;
      const officeShifts = shifts[officeShiftKey] || {};
      if (officeShifts[staffId]?.[dateKey] > 0) {
        otherOffices.push({ officeId: office.id, officeName: office.name, hours: officeShifts[staffId][dateKey] });
      }
    });
    return otherOffices;
  };

  const getDuplicateStaffForDate = (dateStr, officeId) => {
    const office = offices.find(o => o.id === officeId);
    if (!office) return [];
    const duplicates = [];
    const assignedStaff = getAssignedStaff(office);
    const officeShifts = shifts[`${officeId}_${selectedMonth}`] || {};

    assignedStaff.forEach(staff => {
      if (isManager(staff.role)) return;
      const hoursHere = officeShifts[staff.id]?.[dateStr] || 0;
      if (hoursHere > 0) {
        const otherOffices = getOtherOfficeShiftsForStaff(staff.id, dateStr, officeId);
        const sameNameOffices = [];
        offices.forEach(otherOffice => {
          if (otherOffice.id === officeId) return;
          const officeShiftKey = `${otherOffice.id}_${selectedMonth}`;
          const targetShifts = shifts[officeShiftKey] || {};
          const sameNameAssigned = getAssignedStaff(otherOffice).filter(otherStaff =>
            normalizeName(otherStaff.name) !== '' &&
            normalizeName(otherStaff.name) === normalizeName(staff.name) &&
            otherStaff.id !== staff.id &&
            (targetShifts[otherStaff.id]?.[dateStr] || 0) > 0
          );
          if (sameNameAssigned.length > 0) {
            sameNameOffices.push({
              officeId: otherOffice.id,
              officeName: otherOffice.name,
              hours: targetShifts[sameNameAssigned[0].id][dateStr]
            });
          }
        });

        const mergedOffices = [...otherOffices];
        sameNameOffices.forEach(dup => {
          if (!mergedOffices.some(existing => existing.officeId === dup.officeId)) {
            mergedOffices.push(dup);
          }
        });

        if (mergedOffices.length > 0) {
          duplicates.push({ staffId: staff.id, staffName: staff.name, otherOffices: mergedOffices });
        }
      }
    });
    return duplicates;
  };

  const getWorkingStaffForDate = (dateStr, officeId) => {
    const office = offices.find(o => o.id === officeId);
    if (!office) return [];
    const officeShifts = shifts[`${officeId}_${selectedMonth}`] || {};
    return getAssignedStaff(office).filter(staff => {
      const hours = officeShifts[staff.id]?.[dateStr];
      return hours && hours > 0;
    });
  };

  const getMonthlyTotal = (staffId) => {
    if (!currentShifts[staffId]) return 0;
    return Object.values(currentShifts[staffId]).reduce((sum, h) => sum + (h || 0), 0);
  };

  // 日ごとのチェック結果を取得
  const getDailyCheckResult = (day, officeId) => {
    const dateStr = `${selectedMonth}-${String(day).padStart(2, '0')}`;
    const office = offices.find(o => o.id === officeId);
    if (!office) return null;

    const workingStaff = getWorkingStaffForDate(dateStr, officeId);
    if (workingStaff.length === 0) return null;

    const minimum = checkMinimumStaffRequirement({ workingStaff, childCount });
    const duplicates = getDuplicateStaffForDate(dateStr, officeId);
    const kahai = checkKahaiBonus({ workingStaff, childCount, weeklyStandardHours: office.weeklyStandardHours || 40 });
    const welfare = checkWelfareProfessionalBonus(workingStaff, office.weeklyStandardHours || 40);

    return { minimum, duplicates, kahai, welfare, workingCount: workingStaff.length };
  };

  // 月間サマリー
  const monthlyCheckSummary = useMemo(() => {
    if (!selectedOffice) return null;

    const days = getDaysInMonth();
    const results = [];
    let errorDays = 0;
    let warningDays = 0;
    let okDays = 0;

    for (let day = 1; day <= days; day++) {
      const result = getDailyCheckResult(day, selectedOfficeId);
      if (result) {
        results.push({ day, ...result });
        if (!result.minimum.passed) errorDays++;
        else if (result.duplicates.length > 0) warningDays++;
        else okDays++;
      }
    }

    return { results, errorDays, warningDays, okDays, totalDays: results.length };
  }, [selectedOfficeId, selectedMonth, shifts, childCount, offices, staffList, monthConfigs]);

  // ============================================
  // イベントハンドラ（Firebase連携）
  // ============================================

  const handleShiftChange = async (staffId, day, hours) => {
    if (isMonthLocked) return;
    const dateKey = `${selectedMonth}-${String(day).padStart(2, '0')}`;

    // ローカル状態を先に更新（即時反映）
    const newShifts = { ...shifts };
    if (!newShifts[shiftKey]) newShifts[shiftKey] = {};
    if (!newShifts[shiftKey][staffId]) newShifts[shiftKey][staffId] = {};

    if (hours === '' || hours === '0' || hours === 0) {
      delete newShifts[shiftKey][staffId][dateKey];
    } else {
      newShifts[shiftKey][staffId][dateKey] = Number(hours);
    }
    setShifts(newShifts);

    // Firestoreに保存
    try {
      await saveShiftDocument(selectedOfficeId, selectedMonth, {
        data: newShifts[shiftKey],
        monthlyAssignments: getMonthlyAssignments(selectedOfficeId)
      });
    } catch (error) {
      console.error('Error updating shift:', error);
      alert('シフトの保存に失敗しました');
    }
  };

  const handleUpdateMonthlyAssignment = async (staffId, field, value) => {
    if (!selectedOfficeId || isMonthLocked) return;
    const key = `${selectedOfficeId}_${selectedMonth}`;
    const currentAssignments = getMonthlyAssignments(selectedOfficeId);
    const updatedAssignments = currentAssignments.map((assignment) =>
      assignment.staffId === staffId ? { ...assignment, [field]: value } : assignment
    );

    setMonthConfigs(prev => ({
      ...prev,
      [key]: {
        assignments: updatedAssignments,
        locked: !!prev[key]?.locked,
        lockedAt: prev[key]?.lockedAt || null
      }
    }));

    try {
      await saveShiftDocument(selectedOfficeId, selectedMonth, {
        monthlyAssignments: updatedAssignments
      });
    } catch (error) {
      console.error('Error updating monthly assignment:', error);
      alert('月別設定の保存に失敗しました');
    }
  };

  const handleConfirmMonthSnapshot = async () => {
    if (!selectedOfficeId) return;
    const key = `${selectedOfficeId}_${selectedMonth}`;
    const assignments = getMonthlyAssignments(selectedOfficeId);
    const lockedAt = new Date().toISOString();

    setMonthConfigs(prev => ({
      ...prev,
      [key]: { assignments, locked: true, lockedAt }
    }));

    try {
      await saveShiftDocument(selectedOfficeId, selectedMonth, {
        monthlyAssignments: assignments,
        locked: true,
        lockedAt
      });
      alert('この月を確定しました。取り消すまで編集できません。');
    } catch (error) {
      console.error('Error confirming month snapshot:', error);
      alert('月次確定の保存に失敗しました');
    }
  };

  const handleUnconfirmMonthSnapshot = async () => {
    if (!selectedOfficeId) return;
    const key = `${selectedOfficeId}_${selectedMonth}`;
    const assignments = getMonthlyAssignments(selectedOfficeId);

    setMonthConfigs(prev => ({
      ...prev,
      [key]: { assignments, locked: false, lockedAt: null }
    }));

    try {
      await saveShiftDocument(selectedOfficeId, selectedMonth, {
        monthlyAssignments: assignments,
        locked: false,
        lockedAt: null
      });
      alert('月次確定を取り消しました。再編集できます。');
    } catch (error) {
      console.error('Error unconfirming month snapshot:', error);
      alert('月次確定の取り消しに失敗しました');
    }
  };

  const handleSaveStaff = async () => {
    if (!staffForm.name.trim()) return;

    try {
      const data = {
        ...staffForm,
        yearsOfService: Number(staffForm.yearsOfService),
        updatedAt: new Date().toISOString()
      };

      if (editingStaff) {
        await updateDoc(doc(db, STAFF_COLLECTION, editingStaff.id), data);
      } else {
        const newId = Date.now().toString();
        await setDoc(doc(db, STAFF_COLLECTION, newId), {
          ...data,
          id: newId,
          createdAt: new Date().toISOString()
        });
      }

      setShowStaffModal(false);
      setEditingStaff(null);
      setStaffForm({ name: '', qualifications: [], employmentType: 'fulltime_dedicated', yearsOfService: 0, hasWelfareExperience: false, isDriver: false });
    } catch (error) {
      console.error('Error saving staff:', error);
      alert('職員の保存に失敗しました');
    }
  };

  const handleDeleteStaff = async (staffId) => {
    if (!confirm('この職員を削除しますか？')) return;
    try {
      await deleteDoc(doc(db, STAFF_COLLECTION, staffId));
      // 全事業所の配属からも削除
      for (const office of offices) {
        const newAssignments = (office.assignments || []).filter(a => a.staffId !== staffId);
        if (newAssignments.length !== (office.assignments || []).length) {
          await updateDoc(doc(db, OFFICE_COLLECTION, office.id), { assignments: newAssignments });
        }
      }
    } catch (error) {
      console.error('Error deleting staff:', error);
      alert('職員の削除に失敗しました');
    }
  };

  const handleSaveOffice = async () => {
    if (!officeForm.name.trim()) return;

    try {
      const data = {
        name: officeForm.name,
        weeklyStandardHours: Number(officeForm.weeklyStandardHours),
        assignments: editingOffice?.assignments || [],
        updatedAt: new Date().toISOString()
      };

      if (editingOffice) {
        await updateDoc(doc(db, OFFICE_COLLECTION, editingOffice.id), data);
      } else {
        const newId = 'office_' + Date.now();
        await setDoc(doc(db, OFFICE_COLLECTION, newId), {
          ...data,
          id: newId,
          createdAt: new Date().toISOString()
        });
      }

      setShowOfficeModal(false);
      setEditingOffice(null);
      setOfficeForm({ name: '', weeklyStandardHours: 40 });
    } catch (error) {
      console.error('Error saving office:', error);
      alert('事業所の保存に失敗しました');
    }
  };

  const handleDeleteOffice = async (officeId) => {
    if (!confirm('この事業所を削除しますか？')) return;
    try {
      await deleteDoc(doc(db, OFFICE_COLLECTION, officeId));
      if (selectedOfficeId === officeId) {
        setSelectedOfficeId(offices.filter(o => o.id !== officeId)[0]?.id || null);
      }
    } catch (error) {
      console.error('Error deleting office:', error);
      alert('事業所の削除に失敗しました');
    }
  };

  const handleAssignStaff = async () => {
    if (!assignForm.staffId || !selectedOffice) return;

    const targetStaff = staffList.find(s => s.id === assignForm.staffId);
    if (!targetStaff) {
      alert('職員情報が見つかりません');
      return;
    }

    const current = selectedOffice.assignments || [];
    if (current.some(a => a.staffId === assignForm.staffId)) {
      alert('この職員は既に配属されています');
      return;
    }

    const assignedOffices = getAssignedOfficesForStaff(assignForm.staffId);
    const isMultiOfficeAllowed = canAssignToMultipleOffices({
      role: assignForm.role,
      employmentType: targetStaff.employmentType
    });
    const needsAutoMove = !isMultiOfficeAllowed && assignedOffices.some(office => office.id !== selectedOfficeId);

    const newAssignments = [...current, {
      staffId: assignForm.staffId,
      role: assignForm.role,
      assignmentType: assignForm.assignmentType
    }];

    try {
      if (needsAutoMove) {
        const updateTargets = assignedOffices
          .filter(office => office.id !== selectedOfficeId)
          .map(office => {
            const filteredAssignments = (office.assignments || []).filter(a => a.staffId !== assignForm.staffId);
            return updateDoc(doc(db, OFFICE_COLLECTION, office.id), { assignments: filteredAssignments });
          });
        await Promise.all(updateTargets);
      }

      await updateDoc(doc(db, OFFICE_COLLECTION, selectedOfficeId), { assignments: newAssignments });
      const monthlyAssignments = [
        ...getMonthlyAssignments(selectedOfficeId),
        {
          staffId: assignForm.staffId,
          role: assignForm.role,
          assignmentType: assignForm.assignmentType,
          employmentType: targetStaff.employmentType || 'fulltime_dedicated'
        }
      ];
      const key = `${selectedOfficeId}_${selectedMonth}`;
      setMonthConfigs(prev => ({
        ...prev,
        [key]: {
          assignments: monthlyAssignments,
          locked: !!prev[key]?.locked,
          lockedAt: prev[key]?.lockedAt || null
        }
      }));
      await saveShiftDocument(selectedOfficeId, selectedMonth, { monthlyAssignments });
      setShowAssignModal(false);
      setAssignForm({ staffId: '', role: '指導員', assignmentType: 'dedicated' });
      if (needsAutoMove) {
        alert('対象外職員のため、他事業所の配属を解除して現在の事業所へ移動しました');
      }
    } catch (error) {
      console.error('Error assigning staff:', error);
      alert('配属の保存に失敗しました');
    }
  };

  const handleUnassignStaff = async (staffId) => {
    if (!confirm('この職員の配属を解除しますか？')) return;
    const newAssignments = (selectedOffice.assignments || []).filter(a => a.staffId !== staffId);
    try {
      await updateDoc(doc(db, OFFICE_COLLECTION, selectedOfficeId), { assignments: newAssignments });
      const monthlyAssignments = getMonthlyAssignments(selectedOfficeId).filter(a => a.staffId !== staffId);
      const key = `${selectedOfficeId}_${selectedMonth}`;
      setMonthConfigs(prev => ({
        ...prev,
        [key]: {
          assignments: monthlyAssignments,
          locked: !!prev[key]?.locked,
          lockedAt: prev[key]?.lockedAt || null
        }
      }));
      await saveShiftDocument(selectedOfficeId, selectedMonth, { monthlyAssignments });
    } catch (error) {
      console.error('Error unassigning staff:', error);
      alert('配属解除に失敗しました');
    }
  };

  const handleUpdateAssignment = async (staffId, field, value) => {
    const newAssignments = (selectedOffice.assignments || []).map(a =>
      a.staffId === staffId ? { ...a, [field]: value } : a
    );
    try {
      await updateDoc(doc(db, OFFICE_COLLECTION, selectedOfficeId), { assignments: newAssignments });
    } catch (error) {
      console.error('Error updating assignment:', error);
      alert('配属情報の更新に失敗しました');
    }
  };

  const handleQualificationChange = (qual) => {
    const current = staffForm.qualifications || [];
    if (current.includes(qual)) {
      setStaffForm({ ...staffForm, qualifications: current.filter(q => q !== qual) });
    } else {
      setStaffForm({ ...staffForm, qualifications: [...current, qual] });
    }
  };

  // デモデータ投入関数
  const loadDemoData = async () => {
    if (!confirm('デモデータを読み込みますか？既存のデータは上書きされます。')) return;

    try {
      // 職員マスタ
      const demoStaff = [
        { id: '1', name: '山田太郎', qualifications: ['児童指導員（5年以上）', '社会福祉士'], employmentType: 'fulltime_dedicated', yearsOfService: 8, hasWelfareExperience: true },
        { id: '2', name: '佐藤花子', qualifications: ['保育士'], employmentType: 'fulltime_dedicated', yearsOfService: 5, hasWelfareExperience: true },
        { id: '3', name: '鈴木一郎', qualifications: ['児童指導員（5年未満）'], employmentType: 'fulltime_concurrent', yearsOfService: 2, hasWelfareExperience: true },
        { id: '4', name: '高橋美咲', qualifications: ['保育士', '公認心理師'], employmentType: 'parttime_dedicated', yearsOfService: 3, hasWelfareExperience: false },
        { id: '5', name: '田中健二', qualifications: ['理学療法士'], employmentType: 'fulltime_dedicated', yearsOfService: 6, hasWelfareExperience: true },
        { id: '6', name: '渡辺洋子', qualifications: ['児童指導員（5年以上）', '介護福祉士'], employmentType: 'fulltime_dedicated', yearsOfService: 7, hasWelfareExperience: true },
        { id: '7', name: '伊藤誠', qualifications: ['保育士'], employmentType: 'parttime_concurrent', yearsOfService: 1, hasWelfareExperience: false },
      ];

      for (const staff of demoStaff) {
        await setDoc(doc(db, STAFF_COLLECTION, staff.id), { ...staff, createdAt: new Date().toISOString() });
      }

      // 事業所
      const demoOffices = [
        {
          id: 'office1', name: 'ひまわり事業所', weeklyStandardHours: 40,
          assignments: [
            { staffId: '1', role: '管理者兼児発管', assignmentType: 'dedicated' },
            { staffId: '2', role: '児童指導員', assignmentType: 'dedicated' },
            { staffId: '3', role: '児童指導員', assignmentType: 'concurrent' },
            { staffId: '5', role: '専門職', assignmentType: 'dedicated' },
          ]
        },
        {
          id: 'office2', name: 'さくら事業所', weeklyStandardHours: 40,
          assignments: [
            { staffId: '6', role: '管理者兼児発管', assignmentType: 'dedicated' },
            { staffId: '4', role: '児童指導員', assignmentType: 'dedicated' },
            { staffId: '3', role: '児童指導員', assignmentType: 'concurrent' },
            { staffId: '7', role: '指導員', assignmentType: 'concurrent' },
          ]
        }
      ];

      for (const office of demoOffices) {
        await setDoc(doc(db, OFFICE_COLLECTION, office.id), { ...office, createdAt: new Date().toISOString() });
      }

      // シフト（重複あり）
      const month = currentMonth;
      await setDoc(doc(db, SHIFT_COLLECTION, `office1_${month}`), {
        officeId: 'office1',
        month: month,
        data: {
          '1': { [`${month}-01`]: 8, [`${month}-02`]: 8, [`${month}-03`]: 8, [`${month}-04`]: 8, [`${month}-05`]: 8 },
          '2': { [`${month}-01`]: 8, [`${month}-02`]: 8, [`${month}-03`]: 8, [`${month}-04`]: 8, [`${month}-05`]: 8 },
          '3': { [`${month}-01`]: 8, [`${month}-02`]: 8, [`${month}-03`]: 4 },
          '5': { [`${month}-01`]: 8, [`${month}-02`]: 8, [`${month}-03`]: 8, [`${month}-04`]: 8, [`${month}-05`]: 8 },
        }
      });

      await setDoc(doc(db, SHIFT_COLLECTION, `office2_${month}`), {
        officeId: 'office2',
        month: month,
        data: {
          '6': { [`${month}-01`]: 8, [`${month}-02`]: 8, [`${month}-03`]: 8, [`${month}-04`]: 8, [`${month}-05`]: 8 },
          '4': { [`${month}-01`]: 6, [`${month}-02`]: 6, [`${month}-03`]: 6, [`${month}-04`]: 6, [`${month}-05`]: 6 },
          '3': { [`${month}-03`]: 4, [`${month}-04`]: 8, [`${month}-05`]: 8 },
          '7': { [`${month}-01`]: 4, [`${month}-02`]: 4 },
        }
      });

      setSelectedOfficeId('office1');
      alert('デモデータを読み込みました！');
    } catch (error) {
      console.error('Error loading demo data:', error);
      alert('デモデータの読み込みに失敗しました');
    }
  };

  // ============================================
  // レンダリング
  // ============================================

  // ローディング表示
  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-indigo-500 mx-auto mb-4"></div>
          <p className="text-gray-600">読み込み中...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 flex flex-col">
      {/* ヘッダー */}
      <header className="bg-gradient-to-r from-indigo-500 to-purple-600 text-white px-6 py-4 shadow-lg">
        <div className="flex justify-between items-center">
          <h1 className="text-xl font-semibold">🏢 放課後等デイサービス 人員配置チェッカー</h1>
          <button
            onClick={loadDemoData}
            className="px-4 py-2 bg-white/20 hover:bg-white/30 rounded-lg text-sm transition-colors"
          >
            📥 デモデータ読込
          </button>
        </div>
      </header>

      {/* タブ */}
      <nav className="bg-white border-b flex px-4 overflow-x-auto">
        {[
          { id: 'shift', icon: '📅', label: 'シフト入力' },
          { id: 'check', icon: '✅', label: '月間チェック' },
          { id: 'staff', icon: '👤', label: '職員マスタ' },
          { id: 'office', icon: '🏠', label: '事業所管理' },
        ].map(tab => (
          <button
            key={tab.id}
            className={`px-4 py-3 text-sm border-b-2 transition-colors whitespace-nowrap ${activeTab === tab.id ? 'border-indigo-500 text-indigo-600 font-medium' : 'border-transparent text-gray-500 hover:text-gray-700'}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.icon} {tab.label}
          </button>
        ))}
      </nav>

      {/* メインコンテンツ */}
      <main className="flex-1 p-4">
        <div className="bg-white rounded-xl shadow-sm p-5">

          {/* ============================================ */}
          {/* シフト入力タブ */}
          {/* ============================================ */}
          {activeTab === 'shift' && (
            <div>
              <div className="flex flex-wrap gap-4 items-center mb-4 pb-4 border-b">
                <div className="flex items-center gap-2">
                  <label className="text-sm font-medium text-gray-600">事業所:</label>
                  <select value={selectedOfficeId || ''} onChange={(e) => setSelectedOfficeId(e.target.value)} className="px-3 py-2 border rounded-lg text-sm">
                    <option value="">選択してください</option>
                    {offices.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                </div>
                <div className="flex items-center gap-2">
                  <label className="text-sm font-medium text-gray-600">対象月:</label>
                  <input type="month" value={selectedMonth} onChange={(e) => setSelectedMonth(e.target.value)} className="px-3 py-2 border rounded-lg text-sm" />
                </div>
                <div className="flex items-center gap-2">
                  <label className="text-sm font-medium text-gray-600">利用児童数:</label>
                  <input type="number" min="1" max="50" value={childCount} onChange={(e) => setChildCount(Number(e.target.value))} className="w-20 px-3 py-2 border rounded-lg text-sm" />
                  <span className="text-sm text-gray-500">名</span>
                </div>
                <div className="flex items-center gap-2">
                  {isMonthLocked ? (
                    <button onClick={handleUnconfirmMonthSnapshot} className="px-4 py-2 bg-amber-500 text-white rounded-lg text-sm hover:bg-amber-600">
                      この月の確定を取り消し
                    </button>
                  ) : (
                    <button onClick={handleConfirmMonthSnapshot} className="px-4 py-2 bg-emerald-600 text-white rounded-lg text-sm hover:bg-emerald-700">
                      この月を確定
                    </button>
                  )}
                  <span className={`text-xs ${isMonthLocked ? 'text-amber-700' : 'text-gray-500'}`}>
                    {isMonthLocked ? '確定済み: 役割・雇用区分・勤務時間はロック中' : '未確定: 編集内容は月別ドラフトとして保存'}
                  </span>
                </div>
                {selectedOffice && (
                  <button
                    onClick={() => setShowAssignModal(true)}
                    disabled={isMonthLocked}
                    className="px-4 py-2 bg-indigo-500 text-white rounded-lg text-sm hover:bg-indigo-600 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    ＋ 職員を配属
                  </button>
                )}
              </div>

              {selectedOffice ? (
                <>
                  {/* 月間サマリー */}
                  {monthlyCheckSummary && monthlyCheckSummary.totalDays > 0 && (
                    <div className="mb-4 p-4 bg-gray-50 rounded-lg">
                      <h3 className="text-sm font-medium text-gray-700 mb-2">📊 月間サマリー</h3>
                      <div className="flex gap-4 text-sm">
                        <span className="flex items-center gap-1">
                          <span className="w-3 h-3 bg-green-500 rounded-full"></span>
                          基準OK: {monthlyCheckSummary.okDays}日
                        </span>
                        <span className="flex items-center gap-1">
                          <span className="w-3 h-3 bg-yellow-500 rounded-full"></span>
                          重複警告: {monthlyCheckSummary.warningDays}日
                        </span>
                        <span className="flex items-center gap-1">
                          <span className="w-3 h-3 bg-red-500 rounded-full"></span>
                          基準NG: {monthlyCheckSummary.errorDays}日
                        </span>
                      </div>
                    </div>
                  )}

                  {getAssignedStaff(selectedOffice).length > 0 ? (
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm border-collapse">
                        <thead>
                          <tr className="bg-gray-50">
                            <th className="sticky left-0 bg-gray-50 px-3 py-2 text-left font-medium text-gray-700 border-b z-10 min-w-[100px]">職員名</th>
                            <th className="sticky left-[100px] bg-gray-50 px-3 py-2 text-left font-medium text-gray-700 border-b z-10 min-w-[130px]">役職</th>
                            <th className="sticky left-[230px] bg-gray-50 px-3 py-2 text-left font-medium text-gray-700 border-b z-10 min-w-[120px]">雇用区分</th>
                            {[...Array(getDaysInMonth())].map((_, i) => {
                              const day = i + 1;
                              const checkResult = getDailyCheckResult(day, selectedOfficeId);
                              let bgClass = '';
                              if (checkResult) {
                                if (!checkResult.minimum.passed) bgClass = 'bg-red-100';
                                else if (checkResult.duplicates.length > 0) bgClass = 'bg-yellow-100';
                                else bgClass = 'bg-green-50';
                              }
                              return (
                                <th key={day} className={`px-1 py-2 text-center font-medium border-b min-w-[44px] ${isWeekend(day) ? 'bg-red-50' : ''} ${bgClass}`}>
                                  <div className="text-xs">{day}</div>
                                  <div className="text-[10px]">{getDayOfWeek(day)}</div>
                                  {checkResult && (
                                    <div className="text-[10px] mt-1">
                                      {!checkResult.minimum.passed ? '❌' : checkResult.duplicates.length > 0 ? '⚠️' : '✅'}
                                    </div>
                                  )}
                                </th>
                              );
                            })}
                            <th className="px-3 py-2 text-center font-medium text-gray-700 border-b bg-blue-50 min-w-[60px]">合計</th>
                          </tr>
                        </thead>
                        <tbody>
                          {getAssignedStaff(selectedOffice).map(staff => {
                            const empType = EMPLOYMENT_TYPES.find(e => e.id === staff.employmentType);
                            return (
                              <tr key={staff.id} className="hover:bg-gray-50">
                                <td className="sticky left-0 bg-white px-3 py-2 border-b z-10">
                                  <div className="font-medium text-sm">{staff.name} {staff.isDriver ? '🚗' : ''}</div>
                                  <div className="text-xs text-gray-500">{empType?.label}</div>
                                </td>
                                <td className="sticky left-[100px] bg-white px-2 py-2 border-b z-10 text-xs">
                                  <select
                                    value={staff.role}
                                    disabled={isMonthLocked}
                                    onChange={(e) => handleUpdateMonthlyAssignment(staff.id, 'role', e.target.value)}
                                    className="w-full text-xs border rounded px-1 py-1 disabled:opacity-50 disabled:cursor-not-allowed"
                                  >
                                    {ROLES.map(r => <option key={r} value={r}>{r}</option>)}
                                  </select>
                                </td>
                                <td className="sticky left-[230px] bg-white px-2 py-2 border-b z-10 text-xs">
                                  <select
                                    value={staff.employmentType}
                                    disabled={isMonthLocked}
                                    onChange={(e) => handleUpdateMonthlyAssignment(staff.id, 'employmentType', e.target.value)}
                                    className="w-full text-xs border rounded px-1 py-1 disabled:opacity-50 disabled:cursor-not-allowed"
                                  >
                                    {EMPLOYMENT_TYPES.map(e => <option key={e.id} value={e.id}>{e.label}</option>)}
                                  </select>
                                </td>
                                {[...Array(getDaysInMonth())].map((_, i) => {
                                  const day = i + 1;
                                  const dateKey = `${selectedMonth}-${String(day).padStart(2, '0')}`;
                                  const hours = currentShifts[staff.id]?.[dateKey] || '';
                                  const otherOffices = getOtherOfficeShiftsForStaff(staff.id, dateKey, selectedOfficeId);
                                  const hasDuplicate = hours > 0 && otherOffices.length > 0;
                                  return (
                                    <td key={day} className={`px-0 py-1 border-b ${isWeekend(day) ? 'bg-red-50' : ''} ${hasDuplicate ? 'bg-yellow-100' : ''}`} title={hasDuplicate ? `⚠️ 他事業所でも勤務: ${otherOffices.map(o => o.officeName).join(', ')}` : ''}>
                                      <div className="relative">
                                        <input
                                          type="number"
                                          min="0"
                                          max="12"
                                          value={hours}
                                          onChange={(e) => handleShiftChange(staff.id, day, e.target.value)}
                                          disabled={isMonthLocked}
                                          className={`w-10 px-1 py-1 text-center text-sm border rounded focus:ring-1 focus:ring-indigo-500 disabled:opacity-60 disabled:cursor-not-allowed ${hasDuplicate ? 'border-yellow-500 bg-yellow-50' : ''}`}
                                        />
                                        {hasDuplicate && <span className="absolute -top-1 -right-1 text-yellow-600 text-[10px]">⚠️</span>}
                                      </div>
                                    </td>
                                  );
                                })}
                                <td className="px-3 py-2 border-b text-center font-medium bg-blue-50">{getMonthlyTotal(staff.id)}h</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>

                      {/* 日別チェック詳細 */}
                      <div className="mt-6">
                        <h3 className="text-sm font-medium text-gray-700 mb-3">📋 日別配置チェック結果</h3>
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 max-h-96 overflow-y-auto">
                          {[...Array(getDaysInMonth())].map((_, i) => {
                            const day = i + 1;
                            const result = getDailyCheckResult(day, selectedOfficeId);
                            if (!result) return null;

                            return (
                              <div key={day} className={`p-3 rounded-lg border ${!result.minimum.passed ? 'bg-red-50 border-red-200' : result.duplicates.length > 0 ? 'bg-yellow-50 border-yellow-200' : 'bg-green-50 border-green-200'}`}>
                                <div className="flex justify-between items-center mb-2">
                                  <span className="font-medium">{selectedMonth.split('-')[1]}/{day}（{getDayOfWeek(day)}）</span>
                                  <span className="text-lg">{!result.minimum.passed ? '❌' : result.duplicates.length > 0 ? '⚠️' : '✅'}</span>
                                </div>
                                <div className="text-xs space-y-1">
                                  <div>出勤: {result.workingCount}名</div>
                                  {!result.minimum.passed && (
                                    <div className="text-red-600">
                                      {result.minimum.errors.map((e, idx) => <div key={idx}>・{e}</div>)}
                                    </div>
                                  )}
                                  {result.duplicates.length > 0 && (
                                    <div className="text-yellow-700">
                                      ・重複: {result.duplicates.map(d => d.staffName).join(', ')}
                                    </div>
                                  )}
                                  {result.minimum.passed && (
                                    <>
                                      {result.kahai.eligible && (
                                        <div className="text-blue-600">・加配加算: {result.kahai.units}単位（{result.kahai.classification?.unitKey}）</div>
                                      )}
                                      {result.welfare.eligible && (
                                        <div className="text-purple-600">・福祉専門職員加算{result.welfare.level}: {result.welfare.units}単位</div>
                                      )}
                                    </>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="text-center py-10 text-gray-500">職員が配属されていません。「＋ 職員を配属」から追加してください。</div>
                  )}
                </>
              ) : (
                <div className="text-center py-10 text-gray-500">事業所を選択してください</div>
              )}
            </div>
          )}

          {/* ============================================ */}
          {/* 月間チェックタブ */}
          {/* ============================================ */}
          {activeTab === 'check' && (
            <div>
              <div className="flex flex-wrap gap-4 items-center mb-6 pb-4 border-b">
                <div className="flex items-center gap-2">
                  <label className="text-sm font-medium text-gray-600">事業所:</label>
                  <select value={selectedOfficeId || ''} onChange={(e) => setSelectedOfficeId(e.target.value)} className="px-3 py-2 border rounded-lg text-sm">
                    {offices.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                </div>
                <div className="flex items-center gap-2">
                  <label className="text-sm font-medium text-gray-600">対象月:</label>
                  <input type="month" value={selectedMonth} onChange={(e) => setSelectedMonth(e.target.value)} className="px-3 py-2 border rounded-lg text-sm" />
                </div>
                <div className="flex items-center gap-2">
                  <label className="text-sm font-medium text-gray-600">利用児童数:</label>
                  <input type="number" min="1" max="50" value={childCount} onChange={(e) => setChildCount(Number(e.target.value))} className="w-20 px-3 py-2 border rounded-lg text-sm" />
                  <span className="text-sm text-gray-500">名</span>
                </div>
              </div>

              {monthlyCheckSummary ? (
                <div className="space-y-6">
                  {/* 総合サマリー */}
                  <div className="grid md:grid-cols-4 gap-4">
                    <div className="p-4 bg-blue-50 rounded-lg border border-blue-200">
                      <div className="text-2xl font-bold text-blue-700">{monthlyCheckSummary.totalDays}</div>
                      <div className="text-sm text-blue-600">シフト入力日数</div>
                    </div>
                    <div className="p-4 bg-green-50 rounded-lg border border-green-200">
                      <div className="text-2xl font-bold text-green-700">{monthlyCheckSummary.okDays}</div>
                      <div className="text-sm text-green-600">基準OK</div>
                    </div>
                    <div className="p-4 bg-yellow-50 rounded-lg border border-yellow-200">
                      <div className="text-2xl font-bold text-yellow-700">{monthlyCheckSummary.warningDays}</div>
                      <div className="text-sm text-yellow-600">重複警告</div>
                    </div>
                    <div className="p-4 bg-red-50 rounded-lg border border-red-200">
                      <div className="text-2xl font-bold text-red-700">{monthlyCheckSummary.errorDays}</div>
                      <div className="text-sm text-red-600">基準NG</div>
                    </div>
                  </div>

                  {/* エラー・警告一覧 */}
                  {(monthlyCheckSummary.errorDays > 0 || monthlyCheckSummary.warningDays > 0) && (
                    <div className="space-y-4">
                      <h3 className="text-lg font-medium">⚠️ 要確認事項</h3>

                      {monthlyCheckSummary.results.filter(r => !r.minimum.passed).length > 0 && (
                        <div className="p-4 bg-red-50 rounded-lg border border-red-200">
                          <h4 className="font-medium text-red-800 mb-2">❌ 配置基準を満たしていない日</h4>
                          <div className="space-y-2">
                            {monthlyCheckSummary.results.filter(r => !r.minimum.passed).map(r => (
                              <div key={r.day} className="text-sm">
                                <span className="font-medium">{selectedMonth.split('-')[1]}/{r.day}:</span>
                                <span className="text-red-700 ml-2">{r.minimum.errors.join(' / ')}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {monthlyCheckSummary.results.filter(r => r.duplicates.length > 0).length > 0 && (
                        <div className="p-4 bg-yellow-50 rounded-lg border border-yellow-200">
                          <h4 className="font-medium text-yellow-800 mb-2">⚠️ 同一日に複数事業所で勤務</h4>
                          <div className="space-y-2">
                            {monthlyCheckSummary.results.filter(r => r.duplicates.length > 0).map(r => (
                              <div key={r.day} className="text-sm">
                                <span className="font-medium">{selectedMonth.split('-')[1]}/{r.day}:</span>
                                {r.duplicates.map((d, i) => (
                                  <span key={i} className="text-yellow-700 ml-2">
                                    {d.staffName}（{d.otherOffices.map(o => o.officeName).join('・')}でも勤務）
                                  </span>
                                ))}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* 加算算定可能日 */}
                  <div className="space-y-4">
                    <h3 className="text-lg font-medium">📊 加算算定状況</h3>

                    <div className="grid md:grid-cols-2 gap-4">
                      {/* 児童指導員等加配加算 */}
                      <div className="p-4 bg-white rounded-lg border">
                        <h4 className="font-medium mb-3">児童指導員等加配加算</h4>
                        {(() => {
                          const kahaiDays = monthlyCheckSummary.results.filter(r => r.kahai.eligible);
                          if (kahaiDays.length === 0) return <div className="text-gray-500 text-sm">算定可能な日がありません</div>;
                          return (
                            <div className="text-sm space-y-1">
                              <div className="text-green-600 font-medium">算定可能: {kahaiDays.length}日</div>
                              {kahaiDays.slice(0, 5).map(r => (
                                <div key={r.day} className="text-gray-600">
                                  {selectedMonth.split('-')[1]}/{r.day}: {r.kahai.units}単位（{r.kahai.classification?.type} {r.kahai.classification?.employmentType}）
                                </div>
                              ))}
                              {kahaiDays.length > 5 && <div className="text-gray-400">...他{kahaiDays.length - 5}日</div>}
                            </div>
                          );
                        })()}
                      </div>

                      {/* 福祉専門職員配置等加算 */}
                      <div className="p-4 bg-white rounded-lg border">
                        <h4 className="font-medium mb-3">福祉専門職員配置等加算</h4>
                        {(() => {
                          const welfareDays = monthlyCheckSummary.results.filter(r => r.welfare.eligible);
                          if (welfareDays.length === 0) return <div className="text-gray-500 text-sm">算定可能な日がありません</div>;
                          return (
                            <div className="text-sm space-y-1">
                              <div className="text-purple-600 font-medium">算定可能: {welfareDays.length}日</div>
                              {welfareDays.slice(0, 5).map(r => (
                                <div key={r.day} className="text-gray-600">
                                  {selectedMonth.split('-')[1]}/{r.day}: 加算{r.welfare.level}（{r.welfare.units}単位）
                                </div>
                              ))}
                              {welfareDays.length > 5 && <div className="text-gray-400">...他{welfareDays.length - 5}日</div>}
                            </div>
                          );
                        })()}
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="text-center py-10 text-gray-500">事業所を選択してください</div>
              )}
            </div>
          )}

          {/* ============================================ */}
          {/* 職員マスタタブ */}
          {/* ============================================ */}
          {activeTab === 'staff' && (
            <div>
              <div className="flex justify-between items-center mb-4 pb-4 border-b">
                <h2 className="text-lg font-medium">職員一覧（全事業所共通）</h2>
                <button onClick={() => { setEditingStaff(null); setStaffForm({ name: '', qualifications: [], employmentType: 'fulltime_dedicated', yearsOfService: 0, hasWelfareExperience: false, isDriver: false }); setShowStaffModal(true); }} className="px-4 py-2 bg-indigo-500 text-white rounded-lg text-sm hover:bg-indigo-600">
                  ＋ 職員を追加
                </button>
              </div>

              {staffList.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50">
                      <tr>
                        <th className="px-4 py-3 text-left font-medium">氏名</th>
                        <th className="px-4 py-3 text-left font-medium">雇用形態</th>
                        <th className="px-4 py-3 text-left font-medium">資格</th>
                        <th className="px-4 py-3 text-left font-medium">勤続年数</th>
                        <th className="px-4 py-3 text-left font-medium">経験者</th>
                        <th className="px-4 py-3 text-center font-medium">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {staffList.map(staff => {
                        const empType = EMPLOYMENT_TYPES.find(e => e.id === staff.employmentType);
                        return (
                          <tr key={staff.id} className="border-t hover:bg-gray-50">
                            <td className="px-4 py-3 font-medium">{staff.name} {staff.isDriver ? '🚗' : ''}</td>
                            <td className="px-4 py-3">
                              <span className={`px-2 py-1 rounded text-xs ${empType?.isFullTime ? 'bg-blue-100 text-blue-800' : 'bg-gray-100 text-gray-800'}`}>
                                {empType?.label}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-xs max-w-xs">{(staff.qualifications || []).join(', ') || '-'}</td>
                            <td className="px-4 py-3">{staff.yearsOfService}年</td>
                            <td className="px-4 py-3">{staff.hasWelfareExperience ? <span className="text-green-600">✓</span> : <span className="text-gray-400">-</span>}</td>
                            <td className="px-4 py-3 text-center">
                              <button onClick={() => { setEditingStaff(staff); setStaffForm({ ...staff }); setShowStaffModal(true); }} className="px-2 py-1 text-indigo-600 hover:bg-indigo-50 rounded">✏️</button>
                              <button onClick={() => handleDeleteStaff(staff.id)} className="px-2 py-1 text-red-600 hover:bg-red-50 rounded ml-1">🗑️</button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="text-center py-10 text-gray-500">職員が登録されていません</div>
              )}
            </div>
          )}

          {/* ============================================ */}
          {/* 事業所管理タブ */}
          {/* ============================================ */}
          {activeTab === 'office' && (
            <div>
              <div className="flex justify-between items-center mb-4 pb-4 border-b">
                <h2 className="text-lg font-medium">事業所一覧</h2>
                <button onClick={() => { setEditingOffice(null); setOfficeForm({ name: '', weeklyStandardHours: 40 }); setShowOfficeModal(true); }} className="px-4 py-2 bg-indigo-500 text-white rounded-lg text-sm hover:bg-indigo-600">
                  ＋ 事業所を追加
                </button>
              </div>

              <div className="space-y-4">
                {offices.map(office => {
                  const assignments = office.assignments || [];
                  return (
                    <div key={office.id} className="border rounded-lg overflow-hidden">
                      <div className="bg-gray-50 px-4 py-3 flex justify-between items-center">
                        <div>
                          <span className="font-medium">{office.name}</span>
                          <span className="text-sm text-gray-500 ml-3">週{office.weeklyStandardHours}h</span>
                        </div>
                        <div className="flex gap-2">
                          <button onClick={() => { setEditingOffice(office); setOfficeForm({ name: office.name, weeklyStandardHours: office.weeklyStandardHours }); setShowOfficeModal(true); }} className="p-1 hover:bg-gray-200 rounded">✏️</button>
                          <button onClick={() => handleDeleteOffice(office.id)} className="p-1 hover:bg-red-100 rounded">🗑️</button>
                        </div>
                      </div>
                      <div className="p-4">
                        <div className="flex justify-between items-center mb-3">
                          <span className="text-sm font-medium text-gray-700">配属職員</span>
                          <button onClick={() => { setSelectedOfficeId(office.id); setShowAssignModal(true); }} className="px-3 py-1 text-sm bg-gray-100 hover:bg-gray-200 rounded">＋ 配属追加</button>
                        </div>
                        {assignments.length > 0 ? (
                          <table className="w-full text-sm">
                            <thead className="bg-gray-50">
                              <tr>
                                <th className="px-3 py-2 text-left">氏名</th>
                                <th className="px-3 py-2 text-left">役職</th>
                                <th className="px-3 py-2 text-left">専任/兼任</th>
                                <th className="px-3 py-2"></th>
                              </tr>
                            </thead>
                            <tbody>
                              {assignments.map(a => {
                                const staff = staffList.find(s => s.id === a.staffId);
                                if (!staff) return null;
                                return (
                                  <tr key={a.staffId} className="border-t">
                                    <td className="px-3 py-2">{staff.name} {staff.isDriver ? '🚗' : ''}</td>
                                    <td className="px-3 py-2">
                                      <select value={a.role} onChange={(e) => { setSelectedOfficeId(office.id); handleUpdateAssignment(a.staffId, 'role', e.target.value); }} className="text-sm border rounded px-2 py-1">
                                        {ROLES.map(r => <option key={r} value={r}>{r}</option>)}
                                      </select>
                                    </td>
                                    <td className="px-3 py-2">
                                      <select value={a.assignmentType} onChange={(e) => { setSelectedOfficeId(office.id); handleUpdateAssignment(a.staffId, 'assignmentType', e.target.value); }} className="text-sm border rounded px-2 py-1">
                                        <option value="dedicated">専任</option>
                                        <option value="concurrent">兼任</option>
                                      </select>
                                    </td>
                                    <td className="px-3 py-2 text-center">
                                      <button onClick={() => { setSelectedOfficeId(office.id); handleUnassignStaff(a.staffId); }} className="text-red-500 hover:bg-red-50 rounded px-2 py-1">×</button>
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        ) : (
                          <div className="text-center py-4 text-gray-400 text-sm">配属職員なし</div>
                        )}
                      </div>
                    </div>
                  );
                })}
                {offices.length === 0 && <div className="text-center py-10 text-gray-500">事業所が登録されていません</div>}
              </div>
            </div>
          )}
        </div>
      </main>

      {/* ============================================ */}
      {/* モーダル群 */}
      {/* ============================================ */}

      {/* 職員モーダル */}
      {showStaffModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setShowStaffModal(false)}>
          <div className="bg-white rounded-xl max-w-2xl w-full max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="p-6">
              <h2 className="text-lg font-semibold mb-4">{editingStaff ? '職員を編集' : '職員を追加'}</h2>

              <div className="grid md:grid-cols-2 gap-4 mb-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">氏名 *</label>
                  <input type="text" value={staffForm.name} onChange={(e) => setStaffForm({ ...staffForm, name: e.target.value })} placeholder="例: 山田太郎" className="w-full px-3 py-2 border rounded-lg" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">雇用形態</label>
                  <select value={staffForm.employmentType} onChange={(e) => setStaffForm({ ...staffForm, employmentType: e.target.value })} className="w-full px-3 py-2 border rounded-lg">
                    {EMPLOYMENT_TYPES.map(e => <option key={e.id} value={e.id}>{e.label}</option>)}
                  </select>
                </div>
              </div>

              <div className="mb-4">
                <label className="block text-sm font-medium text-gray-700 mb-2">資格（複数選択可）</label>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-2 max-h-48 overflow-y-auto p-2 border rounded-lg bg-gray-50">
                  {QUALIFICATIONS.map(qual => (
                    <label key={qual} className="flex items-center gap-2 text-sm cursor-pointer hover:bg-white p-1 rounded">
                      <input type="checkbox" checked={(staffForm.qualifications || []).includes(qual)} onChange={() => handleQualificationChange(qual)} className="rounded text-indigo-600" />
                      <span className="truncate">{qual}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="grid md:grid-cols-2 gap-4 mb-6">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">勤続年数</label>
                  <input type="number" min="0" value={staffForm.yearsOfService} onChange={(e) => setStaffForm({ ...staffForm, yearsOfService: Number(e.target.value) })} className="w-full px-3 py-2 border rounded-lg" />
                </div>
                <div className="space-y-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={staffForm.hasWelfareExperience} onChange={(e) => setStaffForm({ ...staffForm, hasWelfareExperience: e.target.checked })} className="rounded text-indigo-600" />
                    <span className="text-sm">障害福祉サービス経験者</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={!!staffForm.isDriver} onChange={(e) => setStaffForm({ ...staffForm, isDriver: e.target.checked })} className="rounded text-indigo-600" />
                    <span className="text-sm">ドライバー（送迎担当）</span>
                  </label>
                </div>
              </div>

              <div className="flex justify-end gap-3">
                <button onClick={() => setShowStaffModal(false)} className="px-4 py-2 border rounded-lg hover:bg-gray-50">キャンセル</button>
                <button onClick={handleSaveStaff} className="px-4 py-2 bg-indigo-500 text-white rounded-lg hover:bg-indigo-600">保存</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 事業所モーダル */}
      {showOfficeModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setShowOfficeModal(false)}>
          <div className="bg-white rounded-xl max-w-md w-full" onClick={e => e.stopPropagation()}>
            <div className="p-6">
              <h2 className="text-lg font-semibold mb-4">{editingOffice ? '事業所を編集' : '事業所を追加'}</h2>

              <div className="space-y-4 mb-6">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">事業所名 *</label>
                  <input type="text" value={officeForm.name} onChange={(e) => setOfficeForm({ ...officeForm, name: e.target.value })} placeholder="例: ○○事業所" className="w-full px-3 py-2 border rounded-lg" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">週所定労働時間</label>
                  <input type="number" min="32" max="44" value={officeForm.weeklyStandardHours} onChange={(e) => setOfficeForm({ ...officeForm, weeklyStandardHours: Number(e.target.value) })} className="w-full px-3 py-2 border rounded-lg" />
                  <p className="text-xs text-gray-500 mt-1">（32〜44時間）</p>
                </div>
              </div>

              <div className="flex justify-end gap-3">
                <button onClick={() => setShowOfficeModal(false)} className="px-4 py-2 border rounded-lg hover:bg-gray-50">キャンセル</button>
                <button onClick={handleSaveOffice} className="px-4 py-2 bg-indigo-500 text-white rounded-lg hover:bg-indigo-600">保存</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 配属モーダル */}
      {showAssignModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setShowAssignModal(false)}>
          <div className="bg-white rounded-xl max-w-md w-full" onClick={e => e.stopPropagation()}>
            <div className="p-6">
              <h2 className="text-lg font-semibold mb-4">職員を配属</h2>

              <div className="space-y-4 mb-6">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">職員</label>
                  <select value={assignForm.staffId} onChange={(e) => setAssignForm({ ...assignForm, staffId: e.target.value })} className="w-full px-3 py-2 border rounded-lg">
                    <option value="">選択してください</option>
                    {staffList.filter(s => {
                      const office = offices.find(o => o.id === selectedOfficeId);
                      const currentAssignments = office?.assignments || [];
                      if (currentAssignments.some(a => a.staffId === s.id)) return false;

                      const assignedOffices = getAssignedOfficesForStaff(s.id);
                      const isMultiOfficeAllowed = canAssignToMultipleOffices({
                        role: assignForm.role,
                        employmentType: s.employmentType
                      });

                      if (isMultiOfficeAllowed) return true;
                      return assignedOffices.length === 0;
                    }).map(s => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">役職</label>
                  <select value={assignForm.role} onChange={(e) => setAssignForm({ ...assignForm, role: e.target.value })} className="w-full px-3 py-2 border rounded-lg">
                    {ROLES.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">勤務形態</label>
                  <div className="space-y-2">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input type="radio" name="assignmentType" value="dedicated" checked={assignForm.assignmentType === 'dedicated'} onChange={(e) => setAssignForm({ ...assignForm, assignmentType: e.target.value })} className="text-indigo-600" />
                      <span className="text-sm">専任（この事業所のみ）</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input type="radio" name="assignmentType" value="concurrent" checked={assignForm.assignmentType === 'concurrent'} onChange={(e) => setAssignForm({ ...assignForm, assignmentType: e.target.value })} className="text-indigo-600" />
                      <span className="text-sm">兼任（他事業所と兼務）</span>
                    </label>
                  </div>
                </div>
              </div>

              <div className="flex justify-end gap-3">
                <button onClick={() => setShowAssignModal(false)} className="px-4 py-2 border rounded-lg hover:bg-gray-50">キャンセル</button>
                <button onClick={handleAssignStaff} className="px-4 py-2 bg-indigo-500 text-white rounded-lg hover:bg-indigo-600">配属する</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
