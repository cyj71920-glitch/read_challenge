import React, { useState, useEffect, useRef } from 'react';
import { Navbar } from './components/Navbar';
import { ChallengeBanner } from './components/ChallengeBanner';
import { FeedView } from './components/FeedView';
import { ClassRaceTrack } from './components/ClassRaceTrack';
import { MiniRaceWidget } from './components/MiniRaceWidget';
import { AdminDashboard } from './components/AdminDashboard';
import { AdminAuthModal } from './components/AdminAuthModal';
import { ChallengeSubmissionModal } from './components/ChallengeSubmissionModal';
import { EditPostModal } from './components/EditPostModal';
import { Post, StudentRosterItem, ToastMessage, ChallengeMonthInfo } from './types';
import { api } from './services/api';
import { getChallengeMonthStatus } from './utils/challengeDate';
import { INITIAL_STUDENTS_ROSTER, CHALLENGE_MONTHS } from './data/challenges';
import {
  BookOpen,
  Camera,
  X,
  Lock,
  ShieldCheck,
} from 'lucide-react';

export default function App() {
  // Navigation & View states
  const [activeView, setActiveView] = useState<'feed' | 'race' | 'admin'>('feed');
  const [currentMonth, setCurrentMonth] = useState<number | 'all'>(() => {
    const calendarMonth = new Date().getMonth() + 1;
    const availableMonths = CHALLENGE_MONTHS.map((item) => item.month);
    return availableMonths.includes(calendarMonth)
      ? calendarMonth
      : (availableMonths[0] ?? 9);
  });
  const currentMonthRef = useRef(currentMonth);
  currentMonthRef.current = currentMonth;
  const [previewAllMonths, setPreviewAllMonths] = useState<boolean>(false);

  // Admin Authentication State
  // 관리자 비밀번호/세션 토큰은 브라우저 JS에 저장하지 않는다.
  // 로그인 상태는 HttpOnly 쿠키를 서버에서 검증한 결과만 사용한다.
  const [isAdminAuthenticated, setIsAdminAuthenticated] = useState<boolean>(false);
  const [isAdminAuthModalOpen, setIsAdminAuthModalOpen] = useState<boolean>(false);

  useEffect(() => {
    const restoreAdminSession = async () => {
      try {
        const authenticated = await api.getAdminSession();
        setIsAdminAuthenticated(authenticated);
      } catch {
        setIsAdminAuthenticated(false);
      }
    };

    void restoreAdminSession();
  }, []);
  // Dynamic Challenge State
  const lockedDefaults = () => CHALLENGE_MONTHS.map(c => ({
    ...c, adminOverride: 'force_hidden' as const, showStudentIdentity: false,
    title: `${c.month}월 챌린지`, subtitle: '', theme: '', badge: '', missionDescription: '', tips: [], sampleImage: '', missionKeywords: undefined,
  }));
  const [challenges, setChallenges] = useState<ChallengeMonthInfo[]>(lockedDefaults);
  const [raceCounts, setRaceCounts] = useState<Record<string, number>>({});
  const policyVersionRef = useRef('');
  const generationRef = useRef(0);
  const logoutPendingRef = useRef(false);
  useEffect(() => {
    try {
      localStorage.removeItem('library_challenges');
      localStorage.removeItem('reading_challenge_roster');
    } catch {}
  }, []);

  const handleUpdateChallenges = async (updated: ChallengeMonthInfo[]) => {
    const saved = await api.saveChallenges(updated);
    setChallenges(saved.challenges);
    invalidatePosts();
    policyVersionRef.current = saved.policyVersion;
    await loadPostsForMonth(currentMonth, true);
  };

  const handleResetChallenges = async () => {
    const saved = await api.resetChallenges();
    setChallenges(saved.challenges);
    invalidatePosts();
    policyVersionRef.current = saved.policyVersion;
    await loadPostsForMonth(currentMonth, true);
  };

  const handleUpdateRoster = async (newRoster: StudentRosterItem[]) => {
    setRoster(newRoster);
    try {
      await api.saveRoster(newRoster);
    } catch (e) {
      console.error('Failed to save roster to api', e);
    }
  };

  const handleResetRoster = async () => {
    setRoster(INITIAL_STUDENTS_ROSTER);
    try {
      await api.saveRoster(INITIAL_STUDENTS_ROSTER);
    } catch (e) {
      console.error('Failed to reset roster to api', e);
    }
  };

const handleChangeAdminPassword = async (
  currentPw: string,
  newPw: string
) => {
  try {
    await api.saveAdminPassword(currentPw, newPw);
  } catch (error) {
    console.error('관리자 비밀번호 저장 실패:', error);
    throw error;
  }
};

  const handleAdminLogin = async (password: string): Promise<boolean> => {
    await api.adminLogin(password);
    setIsAdminAuthenticated(true);
    return true;
  };

  const handleAdminLoginSuccess = () => {
    setIsAdminAuthenticated(true);
    setIsAdminAuthModalOpen(false);
    setActiveView('admin');
  };

  const handleAdminLogout = async () => {
    logoutPendingRef.current = true;
    invalidatePosts();
    policyVersionRef.current = '';
    setRoster([]);
    setChallenges(lockedDefaults());
    setPreviewAllMonths(false);
    setActiveView('feed');
    try {
      await api.logoutAdmin();
    } finally {
      logoutPendingRef.current = false;
      setIsAdminAuthenticated(false);
      setActiveView('feed');
      addToast('info', '로그아웃 완료', '관리자 모드에서 로그아웃되었습니다.');
    }
  };

  const handleSelectView = (view: 'feed' | 'race' | 'admin') => {
    if (view === 'admin') {
      if (!isAdminAuthenticated) {
        setIsAdminAuthModalOpen(true);
        return;
      }
    }
    setActiveView(view);
  };

  // Filters for Feed
  const [selectedGrade, setSelectedGrade] = useState<string>('all');
  const [selectedClass, setSelectedClass] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Data
  const [posts, setPosts] = useState<Post[]>([]);
  const [roster, setRoster] = useState<StudentRosterItem[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  // Modals
  const [isSubmitModalOpen, setIsSubmitModalOpen] = useState<boolean>(false);
  const [editingPost, setEditingPost] = useState<Post | null>(null);
  const [isEditModalOpen, setIsEditModalOpen] = useState<boolean>(false);
  const [zoomImage, setZoomImage] = useState<{ url: string; title: string } | null>(null);

  const handleOpenEditModal = (post: Post) => {
    setEditingPost(post);
    setIsEditModalOpen(true);
  };

  const handlePostUpdated = (updatedPost: Post) => {
    // A mutation response might have started under a previous privacy policy.
    void loadPostsForMonth(currentMonthRef.current, true);
  };

  // Toast Notifications
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const addToast = (type: 'success' | 'error' | 'info' | 'warning', title: string, message?: string) => {
    const id = Date.now().toString();
    setToasts((prev) => [...prev, { id, type, title, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  };

  const removeToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };

  const knownPostIdsRef = useRef<Set<string>>(new Set());
  const loadedMonthsRef = useRef<Set<number | 'all'>>(new Set());
  const loadingMonthsRef = useRef<Set<number | 'all'>>(new Set());
  const latestPostTimeByMonthRef = useRef<Map<number, string>>(new Map());
  const isInitialLoadDoneRef = useRef<boolean>(false);
  const pollingInFlightRef = useRef<boolean>(false);

  const invalidatePosts = () => {
    generationRef.current++;
    loadedMonthsRef.current.clear();
    loadingMonthsRef.current.clear();
    latestPostTimeByMonthRef.current.clear();
    knownPostIdsRef.current.clear();
    setPosts([]);
    setRaceCounts({});
    setEditingPost(null);
    setIsEditModalOpen(false);
    setIsSubmitModalOpen(false);
    setZoomImage(null);
    setToasts([]);
  };

  const mergePosts = (incoming: Post[], replaceMonth?: number | 'all') => {
    setPosts((prev) => {
      let base = prev;

      if (replaceMonth === 'all') {
        base = [];
      } else if (typeof replaceMonth === 'number') {
        base = prev.filter((p) => p.month !== replaceMonth);
      }

      const byId = new Map<string, Post>();
      [...incoming, ...base].forEach((post) => {
        if (!byId.has(post.id)) {
          byId.set(post.id, post);
        }
      });

      const merged = Array.from(byId.values()).sort(
        (a, b) =>
          new Date(b.createdAt).getTime() -
          new Date(a.createdAt).getTime()
      );

      knownPostIdsRef.current = new Set(merged.map((p) => p.id));
      return merged;
    });
  };

  const loadPostsForMonth = async (
    targetMonth: number | 'all',
    force = false
  ) => {
    if (!force && loadedMonthsRef.current.has(targetMonth)) {
      return;
    }

    if (loadingMonthsRef.current.has(targetMonth)) {
      return;
    }

    const generation = generationRef.current;
    loadingMonthsRef.current.add(targetMonth);

    try {
      const result =
        targetMonth === 'all'
          ? await api.getPosts({ studentView: !isAdminAuthenticated })
          : await api.getPosts({ month: targetMonth, studentView: !isAdminAuthenticated });

      if (generation !== generationRef.current) return;
      if (isAdminAuthenticated && !result.authenticated) {
        invalidatePosts(); setRoster([]); setChallenges(lockedDefaults()); setActiveView('feed'); setIsAdminAuthenticated(false); return;
      }
      if (policyVersionRef.current && result.policyVersion !== policyVersionRef.current) {
        // Settings changed while another month was cached. Purge before reloading.
        invalidatePosts();
        setChallenges(lockedDefaults());
        const refreshGeneration = generationRef.current;
        const fresh = await api.getChallenges(!isAdminAuthenticated);
        if (refreshGeneration !== generationRef.current) return;
        setChallenges(fresh.challenges);
        policyVersionRef.current = fresh.policyVersion;
        if (fresh.policyVersion !== result.policyVersion) { void loadData(); return; }
      } else {
        policyVersionRef.current = result.policyVersion;
      }
      const fetchedPosts = result.posts;
      if (targetMonth === 'all') setRaceCounts(result.raceCounts || {});
      mergePosts(fetchedPosts, targetMonth);
      loadedMonthsRef.current.add(targetMonth);

      if (typeof targetMonth === 'number') {
        const newestTime =
          fetchedPosts.length > 0
            ? fetchedPosts.reduce((latest, post) => {
                return new Date(post.createdAt).getTime() >
                  new Date(latest).getTime()
                  ? post.createdAt
                  : latest;
              }, fetchedPosts[0].createdAt)
            : new Date().toISOString();

        latestPostTimeByMonthRef.current.set(targetMonth, newestTime);
      }
    } finally {
      if (generation === generationRef.current) loadingMonthsRef.current.delete(targetMonth);
    }
  };

  const loadData = async () => {
    setIsLoading(true);
    const generation = generationRef.current;
    try {
      const [fetchedRoster, fetchedSettings] = await Promise.all([api.getRoster(!isAdminAuthenticated), api.getChallenges(!isAdminAuthenticated)]);
      if (generation !== generationRef.current) return;
      if (isAdminAuthenticated && !fetchedSettings.authenticated) {
        invalidatePosts(); setRoster([]); setChallenges(lockedDefaults()); setActiveView('feed'); setIsAdminAuthenticated(false); return;
      }
      if (policyVersionRef.current && policyVersionRef.current !== fetchedSettings.policyVersion) invalidatePosts();
      setRoster(fetchedRoster);
      setChallenges(fetchedSettings.challenges);
      policyVersionRef.current = fetchedSettings.policyVersion;
      await loadPostsForMonth(currentMonthRef.current, true);
    } catch (err) {
      if (generation !== generationRef.current) return;
      invalidatePosts();
      policyVersionRef.current = '';
      setRoster([]);
      setChallenges(lockedDefaults());
      addToast('error', '데이터를 불러오지 못했습니다.', '연결을 확인하고 다시 시도해주세요.');
    } finally {
      setIsLoading(false);
      isInitialLoadDoneRef.current = true;
    }
  };

  useEffect(() => {
    invalidatePosts();
    policyVersionRef.current = '';
    setRoster([]);
    setChallenges(lockedDefaults());
    void loadData();
  }, [isAdminAuthenticated]);

  // 사용자가 다른 월을 선택하면 그 달을 즉시 불러온다.
  // 초기 로딩 도중 월을 바꿔도 놓치지 않도록 최초 완료 여부와 무관하게 실행한다.
  useEffect(() => {
    const loadSelectedMonth = async () => {
      if (!policyVersionRef.current) return;
      try {
        setIsLoading(true);
        await loadPostsForMonth(currentMonth);
      } catch (err) {
        console.warn(`${currentMonth}월 게시글 불러오기 실패:`, err);
      } finally {
        setIsLoading(false);
      }
    };

    loadSelectedMonth();
  }, [currentMonth]);

  // 현재 보고 있는 달의 새 글만 5초마다 확인한다.
  useEffect(() => {
    const intervalId = setInterval(async () => {
      if (logoutPendingRef.current) return;
      if (!document.hidden && !policyVersionRef.current && isInitialLoadDoneRef.current && !pollingInFlightRef.current) {
        pollingInFlightRef.current = true;
        try { await loadData(); } finally { pollingInFlightRef.current = false; }
        return;
      }
      if (
        document.hidden ||
        !isInitialLoadDoneRef.current ||
        pollingInFlightRef.current ||
        !policyVersionRef.current
      ) {
        return;
      }

      const generation = generationRef.current;
      if (currentMonth === 'all') {
        pollingInFlightRef.current = true;
        try {
          const settings = await api.getChallenges(!isAdminAuthenticated);
          if (generation === generationRef.current && isAdminAuthenticated && !settings.authenticated) {
            invalidatePosts(); setRoster([]); setChallenges(lockedDefaults()); setActiveView('feed'); setIsAdminAuthenticated(false); return;
          }
          if (generation === generationRef.current && settings.policyVersion !== policyVersionRef.current) {
            invalidatePosts(); setChallenges(settings.challenges); policyVersionRef.current = settings.policyVersion;
            await loadPostsForMonth('all', true);
          }
        } catch { if (generation === generationRef.current) { invalidatePosts(); setChallenges(lockedDefaults()); } }
        finally { pollingInFlightRef.current = false; }
        return;
      }
      const latestTime = latestPostTimeByMonthRef.current.get(currentMonth);
      if (!latestTime) {
        void loadData();
        return;
      }

      pollingInFlightRef.current = true;

      try {
        const result = await api.getNewPosts(latestTime, currentMonth, !isAdminAuthenticated);
        if (generation !== generationRef.current) return;
        if (isAdminAuthenticated && !result.authenticated) {
          invalidatePosts(); setRoster([]); setChallenges(lockedDefaults()); setActiveView('feed'); setIsAdminAuthenticated(false); return;
        }
        if (result.policyVersion !== policyVersionRef.current) {
          invalidatePosts();
          setChallenges(lockedDefaults());
          const refreshGeneration = generationRef.current;
          const settings = await api.getChallenges(!isAdminAuthenticated);
          if (refreshGeneration !== generationRef.current) return;
          setChallenges(settings.challenges);
          policyVersionRef.current = settings.policyVersion;
          await loadPostsForMonth(currentMonthRef.current, true);
          return;
        }
        const newPosts = result.posts;

        if (!Array.isArray(newPosts) || newPosts.length === 0) {
          return;
        }

        const reallyNewPosts = newPosts.filter(
          (post) => !knownPostIdsRef.current.has(post.id)
        );

        const newestTime = newPosts.reduce((latest, post) => {
          return new Date(post.createdAt).getTime() >
            new Date(latest).getTime()
            ? post.createdAt
            : latest;
        }, latestTime);

        latestPostTimeByMonthRef.current.set(currentMonth, newestTime);

        if (reallyNewPosts.length === 0) {
          return;
        }

        mergePosts(reallyNewPosts);

        const newestOne = reallyNewPosts[0];
        addToast(
          'info',
          '✨ 실시간 새 인증글 도착',
          `${newestOne.grade}학년 ${newestOne.classNum}반 ${newestOne.studentName || '익명'} 학생의 '${newestOne.bookTitle}' 인증이 도착했습니다!`
        );
      } catch (err) {
        if (generation === generationRef.current) { invalidatePosts(); setChallenges(lockedDefaults()); void loadData(); }
        console.warn('실시간 게시글 확인 실패:', err);
      } finally {
        pollingInFlightRef.current = false;
      }
    }, currentMonth === 'all' ? 15000 : 5000);

    return () => {
      clearInterval(intervalId);
    };
  }, [currentMonth, isAdminAuthenticated]);

  const handleLikePost = async (postId: string) => {
    try {
      const result = await api.likePost(postId);

      setPosts((prev) =>
        prev.map((p) =>
          p.id === postId
            ? { ...p, likes: result.likes, liked: result.liked }
            : p
        )
      );
    } catch (err: any) {
      console.error('좋아요 저장 실패:', err);
      addToast(
        'error',
        '좋아요 저장 실패',
        err?.message || '좋아요가 저장되지 않았습니다. 다시 시도해주세요.'
      );
    }
  };

  const handleAddComment = async (
    postId: string,
    text: string,
    authorName: string,
    password: string
  ): Promise<boolean> => {
    try {
      const comments = await api.addComment(
        postId,
        text,
        authorName,
        password
      );

      void loadPostsForMonth(currentMonthRef.current, true);

      addToast(
        'success',
        '댓글 작성 완료',
        '따뜻한 응원 댓글이 등록되었습니다.'
      );
      return true;
    } catch (err: any) {
      console.error('댓글 저장 실패:', err);

      addToast(
        'error',
        '댓글 저장 실패',
        err?.message || '댓글이 저장되지 않았습니다. 다시 시도해주세요.'
      );
      return false;
    }
  };

  const handleUpdateComment = async (
    postId: string,
    commentId: string,
    text: string,
    password: string
  ): Promise<boolean> => {
    try {
      const comments = await api.updateComment(
        postId,
        commentId,
        text,
        password
      );

      void loadPostsForMonth(currentMonthRef.current, true);

      addToast('success', '댓글 수정 완료', '댓글이 수정되었습니다.');
      return true;
    } catch (err: any) {
      console.error('댓글 수정 실패:', err);
      addToast(
        'error',
        '댓글 수정 실패',
        err?.message || '댓글이 수정되지 않았습니다.'
      );
      return false;
    }
  };

  const handleDeletePost = async (postId: string) => {
    try {
      await api.deletePost(postId, undefined, isAdminAuthenticated);
      setPosts((prev) => prev.filter((p) => p.id !== postId));
      knownPostIdsRef.current.delete(postId);
      if (currentMonthRef.current === 'all') void loadPostsForMonth('all', true);
      addToast('info', '삭제 완료', '게시글이 안전하게 삭제되었습니다.');
    } catch (err: any) {
      console.error('게시글 삭제 실패:', err);
      addToast(
        'error',
        '삭제 실패',
        err?.message || '게시글이 삭제되지 않았습니다. 다시 시도해주세요.'
      );
    }
  };

  const handleDeleteComment = async (
    postId: string,
    commentId: string,
    password = '',
    isAdmin = false
  ): Promise<boolean> => {
    try {
      const comments = await api.deleteComment(
        postId,
        commentId,
        password,
        isAdmin
      );

      void loadPostsForMonth(currentMonthRef.current, true);

      addToast('info', '댓글 삭제 완료', '댓글이 삭제되었습니다.');
      return true;
    } catch (err: any) {
      console.error('댓글 삭제 실패:', err);
      addToast(
        'error',
        '댓글 삭제 실패',
        err?.message || '댓글이 삭제되지 않았습니다.'
      );
      return false;
    }
  };

  const monthFilteredPosts = posts.filter((p) => {
    if (p.isDeleted) return false;
    if (currentMonth !== 'all' && p.month !== currentMonth) return false;
    if (selectedGrade !== 'all' && String(p.grade) !== selectedGrade) return false;
    if (selectedClass !== 'all' && String(p.classNum) !== selectedClass) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const matchStudent = (p.studentName || '').toLowerCase().includes(q);
      const matchBook = p.bookTitle.toLowerCase().includes(q);
      const matchContent = p.content.toLowerCase().includes(q);
      if (!matchStudent && !matchBook && !matchContent) return false;
    }
    return true;
  });

  const activeSubmissionMonth =
    typeof currentMonth === 'number'
      ? currentMonth
      : new Date().getMonth() + 1;

  const openSubmission = () => {
    const selected = challenges.find(c => c.month === activeSubmissionMonth);
    if (!selected || !getChallengeMonthStatus(selected).canSubmit) {
      addToast('info', '참여할 수 없는 챌린지입니다.', '공개 및 접수 기간을 확인해주세요.');
      return;
    }
    setIsSubmitModalOpen(true);
  };

  return (
    <div className="min-h-screen bg-[#FFFBEB] text-[#1E293B] flex flex-col font-sans selection:bg-[#FFD100] selection:text-black">
      <Navbar
        currentMonth={currentMonth}
        onSelectMonth={(m) => {
          setCurrentMonth(m);
          if (activeView !== 'feed') setActiveView('feed');
        }}
        activeView={activeView}
        onSelectView={handleSelectView}
        onOpenSubmitModal={openSubmission}
        totalSubmissions={posts.filter((p) => !p.isDeleted).length}
        challenges={challenges}
        previewAllMonths={previewAllMonths}
        isAdminAuthenticated={isAdminAuthenticated}
      />

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6">
        {activeView === 'race' && (
          <ChallengeBanner
            currentMonth={currentMonth}
            onOpenSubmitModal={openSubmission}
            postCount={monthFilteredPosts.length}
            challenges={challenges}
            previewAllMonths={previewAllMonths}
            isAdmin={isAdminAuthenticated}
            onTogglePreviewAll={() => {
              setPreviewAllMonths((prev) => !prev);
              addToast(
                'info',
                previewAllMonths ? '🔒 챌린지 잠금 모드 복원' : '🔓 전체 챌린지 미리보기 활성화',
                previewAllMonths
                  ? '매월 1일 오픈 규칙에 따라 잠긴 달이 비공개됩니다.'
                  : '10월~12월 챌린지 미션 내용을 미리 확인할 수 있습니다.'
              );
            }}
          />
        )}

        {activeView === 'feed' && (
          <div className="space-y-8">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
              <div className="lg:col-span-4 xl:col-span-4 w-full flex flex-col">
                <MiniRaceWidget
                  posts={posts}
                  raceCounts={raceCounts}
                  roster={roster}
                  currentMonth={currentMonth}
                  onExpandFullRace={() => setActiveView('race')}
                  onOpenSubmitModal={openSubmission}
                />
              </div>

              <div className="lg:col-span-8 xl:col-span-8 w-full flex flex-col">
                <ChallengeBanner
                  currentMonth={currentMonth}
                  onOpenSubmitModal={openSubmission}
                  postCount={monthFilteredPosts.length}
                  challenges={challenges}
                  previewAllMonths={previewAllMonths}
                  isAdmin={isAdminAuthenticated}
                  onTogglePreviewAll={() => {
                    setPreviewAllMonths((prev) => !prev);
                    addToast(
                      'info',
                      previewAllMonths ? '🔒 챌린지 잠금 모드 복원' : '🔓 전체 챌린지 미리보기 활성화',
                      previewAllMonths
                        ? '매월 1일 오픈 규칙에 따라 잠긴 달이 비공개됩니다.'
                        : '10월~12월 챌린지 미션 내용을 미리 확인할 수 있습니다.'
                    );
                  }}
                />
              </div>
            </div>

            <div className="w-full">
              <FeedView
                posts={monthFilteredPosts}
                selectedGrade={selectedGrade}
                onChangeGrade={setSelectedGrade}
                selectedClass={selectedClass}
                onChangeClass={setSelectedClass}
                searchQuery={searchQuery}
                onChangeSearch={setSearchQuery}
                onLikePost={handleLikePost}
                onAddComment={handleAddComment}
                onUpdateComment={handleUpdateComment}
                isAdmin={isAdminAuthenticated}
                onDeletePost={handleDeletePost}
                onDeleteComment={handleDeleteComment}
                onOpenSubmitModal={openSubmission}
                onOpenEditModal={handleOpenEditModal}
                onSelectImageZoom={(url, title) => setZoomImage({ url, title })}
              />
            </div>
          </div>
        )}

        {activeView === 'race' && (
          <ClassRaceTrack
            posts={posts}
            raceCounts={raceCounts}
            roster={roster}
            currentMonth={currentMonth}
            onOpenSubmitModal={openSubmission}
          />
        )}

        {activeView === 'admin' && isAdminAuthenticated && policyVersionRef.current && (
  <div className="space-y-4">
    

    <AdminDashboard
      posts={posts}
      roster={roster}
      currentMonth={currentMonth}
      challenges={challenges}
      onUpdateChallenges={handleUpdateChallenges}
      onResetChallenges={handleResetChallenges}
      onUpdateRoster={handleUpdateRoster}
      onResetRoster={handleResetRoster}
      onDeletePost={handleDeletePost}
      onDeleteComment={(postId, commentId) => {
        void handleDeleteComment(postId, commentId, '', true);
      }}
      onOpenEditPost={handleOpenEditModal}
      onRefreshData={loadData}
      onToast={addToast}
      onChangeAdminPassword={handleChangeAdminPassword}
      onLogout={handleAdminLogout}
      previewAllMonths={previewAllMonths}
      onTogglePreviewAll={() => setPreviewAllMonths((p) => !p)}
    />
  </div>
)}
      </main>

      <div className="fixed bottom-6 right-6 z-40">
        <button
          id="floating-btn-submit-post"
          onClick={openSubmission}
          className="flex items-center gap-2 bg-[#4ADE80] hover:bg-[#3ecf73] text-black px-5 py-3 sm:px-6 sm:py-3.5 rounded-full text-sm sm:text-base font-black border-4 border-black shadow-[6px_6px_0px_0px_rgba(0,0,0,1)] hover:shadow-[8px_8px_0px_0px_rgba(0,0,0,1)] active:shadow-none translate-y-[-2px] active:translate-y-[2px] transition-all cursor-pointer"
        >
          <Camera className="w-5 h-5" />
          <span>
            {typeof currentMonth === 'number' ? currentMonth : new Date().getMonth() + 1}월 챌린지 참여하기 📷
          </span>
        </button>
      </div>

      <footer className="mt-12 bg-[#FFD100] border-t-4 border-black py-8 px-4 text-black">
        <div className="max-w-7xl mx-auto flex flex-col md:flex-row items-center justify-between gap-4 text-xs font-bold">
          <div className="flex items-center gap-3">
            <div className="bg-white p-2 rounded-xl border-2 border-black shadow-[2px_2px_0px_0px_rgba(0,0,0,1)]">
              <BookOpen className="w-5 h-5 text-[#FF6B00]" />
            </div>
            <div>
              <p className="font-black text-sm sm:text-base text-black">창녕중학교 월별 독서 챌린지</p>
              <p className="text-black/80 font-bold mt-0.5">
                실시간 독서 챌린지 레이스
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-center md:text-right">
            {isAdminAuthenticated ? (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => handleSelectView('admin')}
                  className="bg-black hover:bg-slate-800 text-white px-3.5 py-1.5 rounded-full border-2 border-black font-black flex items-center gap-1.5 shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] transition cursor-pointer"
                >
                  <ShieldCheck className="w-3.5 h-3.5 text-[#4ADE80]" />
                  <span>관리자 센터 이동</span>
                </button>
                <button
                  onClick={handleAdminLogout}
                  className="bg-white hover:bg-red-50 text-red-600 px-3 py-1.5 rounded-full border-2 border-black font-black text-xs shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] transition cursor-pointer"
                >
                  로그아웃
                </button>
              </div>
            ) : (
              <button
                onClick={() => setIsAdminAuthModalOpen(true)}
                className="bg-white hover:bg-yellow-50 px-3.5 py-1.5 rounded-full border-2 border-black shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] font-black flex items-center gap-1.5 transition text-slate-800 cursor-pointer"
              >
                <Lock className="w-3.5 h-3.5 text-[#FF6B00]" />
                <span>교사용 관리자 로그인</span>
              </button>
            )}

            <p className="text-black/70">
              © 2025 창녕중학교 독서 진흥 프로그램
            </p>
          </div>
        </div>
      </footer>

      <AdminAuthModal
        isOpen={isAdminAuthModalOpen}
        onClose={() => setIsAdminAuthModalOpen(false)}
        onSuccess={handleAdminLoginSuccess}
        onLogin={handleAdminLogin}
        onToast={addToast}
      />

      <ChallengeSubmissionModal
        isOpen={isSubmitModalOpen}
        onClose={() => setIsSubmitModalOpen(false)}
        onSubmitSuccess={() => { void loadPostsForMonth(currentMonthRef.current, true); }}
        targetMonth={activeSubmissionMonth}
        challenges={challenges}
        onErrorToast={(title, msg) => addToast('error', title, msg)}
        onSuccessToast={(title, msg) => addToast('success', title, msg)}
      />

      <EditPostModal
        isOpen={isEditModalOpen}
        post={editingPost}
        isAdmin={isAdminAuthenticated}
        onClose={() => {
          setIsEditModalOpen(false);
          setEditingPost(null);
        }}
        onUpdateSuccess={handlePostUpdated}
        onDeleteSuccess={handleDeletePost}
        onErrorToast={(title, msg) => addToast('error', title, msg)}
        onSuccessToast={(title, msg) => addToast('success', title, msg)}
      />

      {zoomImage && (
        <div
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setZoomImage(null)}
        >
          <div
            className="bg-white rounded-[2rem] border-4 border-black shadow-[10px_10px_0px_0px_rgba(0,0,0,1)] max-w-3xl w-full overflow-hidden p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b-2 border-black pb-2">
              <h3 className="text-sm font-black text-black">{zoomImage.title}</h3>
              <button
                onClick={() => setZoomImage(null)}
                className="bg-[#FFD100] p-1.5 rounded-xl border-2 border-black text-black hover:bg-red-200 transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="aspect-4/3 bg-black rounded-xl overflow-hidden border-2 border-black">
              <img
                src={zoomImage.url}
                alt={zoomImage.title}
                className="w-full h-full object-contain"
              />
            </div>
          </div>
        </div>
      )}

      <div className="fixed top-20 right-4 z-50 flex flex-col gap-2 pointer-events-none max-w-sm w-full">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={`pointer-events-auto p-4 rounded-2xl border-2 border-black shadow-[4px_4px_0px_0px_rgba(0,0,0,1)] text-black flex items-start justify-between gap-3 animate-in slide-in-from-top-2 duration-200 ${
              toast.type === 'success'
                ? 'bg-[#4ADE80]'
                : toast.type === 'error'
                ? 'bg-[#EF4444] text-white'
                : toast.type === 'warning'
                ? 'bg-[#FFD100]'
                : 'bg-[#3B82F6] text-white'
            }`}
          >
            <div className="space-y-0.5">
              <h4 className="text-xs font-black">{toast.title}</h4>
              {toast.message && (
                <p className="text-[11px] font-bold opacity-90">{toast.message}</p>
              )}
            </div>
            <button
              onClick={() => removeToast(toast.id)}
              className="p-1 hover:opacity-75 transition shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

