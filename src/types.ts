export type ChallengeStatusType = 'active' | 'closed' | 'upcoming';
export type AdminOverrideType = 'auto' | 'force_open' | 'force_closed' | 'force_hidden';

export interface ChallengeMonthInfo {
  month: number; // 9, 10, 11, 12 etc.
  title: string; // e.g. "첫문장 챌린지"
  subtitle: string;
  theme: string;
  badge: string;
  iconName: string;
  color: {
    bg: string;
    border: string;
    text: string;
    light: string;
    gradient: string;
  };
  missionDescription: string;
  tips: string[];
  sampleImage: string;
  missionKeywords?: string[]; // For 12월 보물찾기
  isOpen?: boolean; // 레거시 호환용
  unlockDate?: string; // 예: "9월 1일", "10월 1일"
  showStudentIdentity?: boolean; // false by default; only authenticated admins see originals
  adminOverride?: AdminOverrideType; // 관리자 모드 수동 제어 ('auto' | 'force_open' | 'force_closed' | 'force_hidden')
}

export interface CommentItem {
  id: string;
  author: string;
  gradeClass?: string;
  text: string;
  createdAt: string;
  isEdited?: boolean;
  editedAt?: string;
}

export interface CommentEditHistoryItem {
  editedAt: string;
  postId: string;
  commentId: string;
  author: string;
  beforeText: string;
  afterText: string;
}

export interface Post {
  id: string;
  grade: number; // 학년 (1~3)
  classNum: number; // 반 (1~4)
  studentNum?: number; // 번호 (1~50); omitted in private student responses
  studentName?: string; // 이름; omitted in private student responses
  identityHidden?: boolean;
  participantKey?: string;
  bookTitle: string; // 도서명
  bookAuthor?: string; // 저자
  content: string; // 내용 및 소감
  imageUrl: string; // 챌린지 인증 사진 URL
  referenceImageUrl?: string; // 원본 책 표지 등 비교용 두 번째 사진 URL
  month: number; // 챌린지 월 (9, 10, 11, 12)
  challengeTitle: string; // "첫문장 챌린지" 등
  likes: number;
  liked?: boolean;
  comments: CommentItem[];
  createdAt: string;
  syncedToGas?: boolean;
  isDeleted?: boolean;
  isEdited?: boolean;
  editedAt?: string;
  password?: string; // 4자리 숫자 비밀번호 (학생 본인 글 수정용)
}

export interface PostEditHistorySnapshot {
  grade: number | string;
  classNum: number | string;
  studentNum: number | string;
  studentName: string;
  bookTitle: string;
  bookAuthor: string;
  content: string;
  imageUrl: string;
  referenceImageUrl?: string;
}

export interface PostEditHistoryItem {
  editedAt: string;
  postId: string;
  month: number;
  changedFields: string[];
  before: PostEditHistorySnapshot;
  after: PostEditHistorySnapshot;
  passwordChanged: boolean;
}

export interface StudentRosterItem {
  id: string;
  grade: number;
  classNum: number;
  studentNum: number;
  name: string;
  hasSubmittedCurrentMonth?: boolean;
  submissionCount?: number;
  submittedMonths?: number[];
  lastSubmittedAt?: string;
}

export interface ClassRaceItem {
  grade: number;
  classNum: number;
  classLabel: string; // e.g. "1학년 1반"
  totalStudents: number;
  submittedCount: number;
  participationRate: number; // 0 ~ 100%
  rank: number;
  mascotName: string;
  mascotEmoji: string;
  mascotColor: string;
  distancePercent: number;
  isTopRank?: boolean;
  speed?: 'normal' | 'fast' | 'turbo';
}

export interface GasConfig {
  webAppUrl: string;
  adminEmail: string;
  sheetName: string;
  autoEmailAlert: boolean;
  lastSyncedAt?: string;
}

export interface ToastMessage {
  id: string;
  type: 'success' | 'error' | 'info' | 'warning';
  title: string;
  message?: string;
}

