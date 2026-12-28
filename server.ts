import express from 'express';
import path from 'path';
import dotenv from 'dotenv';
import { createHash, createHmac } from 'node:crypto';
import { getChallengeMonthStatus } from './src/utils/challengeDate.js';
import { identityVisible, publicChallenge, publicComment, serializePost, visiblePosts } from './src/lib/challengePolicy.js';
import { Post, StudentRosterItem, GasConfig, ChallengeMonthInfo } from './src/types.js';
import { postsStore, rosterStore, gasConfigStore } from './src/lib/serverStore.js';
import { CHALLENGE_MONTHS } from './src/data/challenges.js';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const getGasUrl = () =>
  process.env.GAS_WEB_APP_URL ||
  process.env.GAS_WEBAPP_URL ||
  gasConfigStore.webAppUrl ||
  '';


// All GAS calls use a server-only shared credential. GET is tunneled through POST
// so the credential never appears in query strings, browser URLs or Drive links.
async function gasFetch(url: string, init: RequestInit = {}) {
  const secret = process.env.GAS_PROXY_SECRET;
  if (!secret || secret.length < 32) throw new Error('GAS_PROXY_SECRET is not configured');
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.hostname !== 'script.google.com' ||
      !/^\/macros\/s\/[^/]+\/exec$/.test(target.pathname)) throw new Error('Invalid GAS URL');
  const configured = process.env.GAS_WEB_APP_URL || process.env.GAS_WEBAPP_URL;
  if (configured) {
    const expected = new URL(configured);
    if (expected.origin !== target.origin || expected.pathname !== target.pathname) throw new Error('GAS URL must match the server environment setting');
  }
  const body = init.method === 'POST'
    ? JSON.parse(String(init.body || '{}'))
    : { action: 'rcProxyGet', query: Object.fromEntries(target.searchParams) };
  target.search = '';
  return fetch(target.toString(), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, rcProxySecret: secret }), cache: 'no-store',
  });
}

function settingsFromGas(data: any): ChallengeMonthInfo[] {
  if (data?.rcPolicyVersion !== 1 || !('rcSettings' in data))
    throw new Error('GAS 개인정보 보호 모듈 연결을 확인해주세요.');
  if (data.rcSettings === null) return CHALLENGE_MONTHS.map(c => ({ ...c, showStudentIdentity: false }));
  if (!Array.isArray(data.rcSettings) || data.rcSettings.length !== CHALLENGE_MONTHS.length ||
      CHALLENGE_MONTHS.some(c => !data.rcSettings.some((v: any) => v?.month === c.month)))
    throw new Error('GAS 챌린지 설정 오류');
  return data.rcSettings;
}
async function readSettings(): Promise<ChallengeMonthInfo[]> {
  const data = await (await gasFetch(getGasUrl(), {
    method: 'POST', body: JSON.stringify({ action: 'rcGetSettings' }),
  })).json();
  return settingsFromGas(data);
}
function policyVersion(challenges: ChallengeMonthInfo[], admin: boolean) {
  return createHash('sha256').update(JSON.stringify([admin, challenges, challenges.map(c => getChallengeMonthStatus(c).status)])).digest('hex');
}
function keyForPost(p: Post) {
  return createHmac('sha256', process.env.GAS_PROXY_SECRET!).update(JSON.stringify([p.month, p.grade, p.classNum, p.studentNum])).digest('hex').slice(0, 24);
}
function projectPost(p: Post, settings: ChallengeMonthInfo[], admin = false) {
  return serializePost(p, admin || identityVisible(settings.find(c => c.month === p.month)), keyForPost(p));
}
async function readPostContext(id: string) {
  const data = await (await gasFetch(getGasUrl(), {
    method: 'POST', body: JSON.stringify({ action: 'rcPostContext', id }),
  })).json();
  const settings = settingsFromGas(data);
  if (!data.postContext) throw new Error('게시글을 찾을 수 없습니다.');
  return { settings, post: data.postContext as Post };
}
async function visiblePostContext(id: string, res: express.Response, admin = false) {
  const ctx = await readPostContext(id);
  if (!admin && !visiblePosts([ctx.post], ctx.settings, false).length) {
    res.status(404).json({ success: false, message: '비공개 게시글입니다.' });
    return null;
  }
  return ctx;
}

const syncPostToGas = async (post: Post): Promise<ChallengeMonthInfo[] | false> => {
  const gasUrl = getGasUrl();
  if (!gasUrl) return false;

  try {
    const response = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'submitPost',
        sheetName: gasConfigStore.sheetName || '독서챌린지_기록',
        post: {
          id: post.id,
          grade: post.grade,
          classNum: post.classNum,
          studentNum: post.studentNum,
          studentName: post.studentName,
          bookTitle: post.bookTitle,
          bookAuthor: post.bookAuthor || '',
          content: post.content,
          imageUrl: post.imageUrl || '',
          referenceImageUrl: post.referenceImageUrl || '',
          month: post.month,
          challengeTitle: post.challengeTitle || '',
          likes: post.likes || 0,
          comments: post.comments || [],
          createdAt: post.createdAt,
          password: post.password || '',
        },
        adminEmail: gasConfigStore.adminEmail,
        sendEmail: gasConfigStore.autoEmailAlert,
      }),
    });

    if (!response.ok) return false;

    const data = await response.json().catch(() => ({}));
    if (data?.success !== true) return false;

    post.syncedToGas = true;
    return settingsFromGas(data);
  } catch (error) {
    console.warn('Google Apps Script sync failed:', error);
    return false;
  }
};

const ADMIN_COOKIE_NAME = 'reading_admin_session';
const ADMIN_COOKIE_MAX_AGE = 12 * 60 * 60;

const getCookieValue = (req: express.Request, name: string): string => {
  const cookieHeader = String(req.headers.cookie || '');
  const parts = cookieHeader.split(';');

  for (const part of parts) {
    const [rawKey, ...rawValue] = part.trim().split('=');
    if (rawKey === name) {
      return decodeURIComponent(rawValue.join('=') || '');
    }
  }

  return '';
};

const verifyAdminTokenWithGas = async (token: string): Promise<boolean> => {
  if (!token) return false;

  const gasUrl = getGasUrl();
  if (!gasUrl) return false;

  try {
    const response = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'verifyAdminSession',
        adminToken: token,
      }),
    });

    const data = await response.json().catch(() => ({}));
    return response.ok && data?.success === true && data?.authenticated === true;
  } catch (error) {
    console.error('관리자 세션 검증 실패:', error);
    return false;
  }
};

const requireAdminSession = async (
  req: express.Request,
  res: express.Response
): Promise<string | null> => {
  const token = getCookieValue(req, ADMIN_COOKIE_NAME);
  const valid = await verifyAdminTokenWithGas(token);

  if (!valid) {
    res.status(401).json({
      success: false,
      authenticated: false,
      message: '관리자 로그인이 필요하거나 세션이 만료되었습니다.',
    });
    return null;
  }

  return token;
};

const setAdminCookie = (res: express.Response, token: string) => {
  const secure = process.env.NODE_ENV === 'production';
  const parts = [
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${ADMIN_COOKIE_MAX_AGE}`,
  ];

  if (secure) {
    parts.push('Secure');
  }

  res.setHeader('Set-Cookie', parts.join('; '));
};

const clearAdminCookie = (res: express.Response) => {
  const secure = process.env.NODE_ENV === 'production';
  const parts = [
    `${ADMIN_COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    'Max-Age=0',
  ];

  if (secure) {
    parts.push('Secure');
  }

  res.setHeader('Set-Cookie', parts.join('; '));
};

app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// ---------------- API ROUTES ----------------
// Admin Authentication
app.post('/api/admin/login', async (req, res) => {
  try {
    const password = String(req.body?.password || '').trim();

    if (!/^\d{4}$/.test(password)) {
      return res.status(400).json({
        success: false,
        authenticated: false,
        message: '관리자 비밀번호는 숫자 4자리로 입력해주세요.',
      });
    }

    const gasUrl = getGasUrl();
    if (!gasUrl) {
      return res.status(500).json({
        success: false,
        authenticated: false,
        message: 'Google Apps Script 연결이 설정되지 않았습니다.',
      });
    }

    const response = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'verifyAdminPassword',
        password,
      }),
    });

    const data = await response.json().catch(() => ({}));

    if (
      !response.ok ||
      data?.success !== true ||
      data?.authenticated !== true ||
      !data?.token
    ) {
      return res.status(401).json({
        success: false,
        authenticated: false,
        message: data?.message || '관리자 비밀번호가 일치하지 않습니다.',
      });
    }

    setAdminCookie(res, String(data.token));

    return res.json({
      success: true,
      authenticated: true,
    });
  } catch (error: any) {
    console.error('관리자 로그인 실패:', error);
    return res.status(500).json({
      success: false,
      authenticated: false,
      message: '관리자 로그인 중 오류가 발생했습니다.',
    });
  }
});

app.get('/api/admin/session', async (req, res) => {
  const token = getCookieValue(req, ADMIN_COOKIE_NAME);
  const authenticated = await verifyAdminTokenWithGas(token);

  if (!authenticated) {
    clearAdminCookie(res);
  }

  return res.json({
    success: true,
    authenticated,
  });
});

app.post('/api/admin/logout', async (req, res) => {
  const token = getCookieValue(req, ADMIN_COOKIE_NAME);

  try {
    const gasUrl = getGasUrl();

    if (token && gasUrl) {
      await gasFetch(gasUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'logoutAdmin',
          adminToken: token,
        }),
      });
    }
  } catch (error) {
    console.error('관리자 GAS 로그아웃 처리 실패:', error);
  }

  clearAdminCookie(res);

  return res.json({
    success: true,
    authenticated: false,
  });
});

app.post('/api/admin/password', async (req, res) => {
  try {
    const adminToken = await requireAdminSession(req, res);
    if (!adminToken) return;

    const currentPassword = String(req.body?.currentPassword || '').trim();
    const newPassword = String(req.body?.newPassword || '').trim();

    if (!/^\d{4}$/.test(currentPassword) || !/^\d{4}$/.test(newPassword)) {
      return res.status(400).json({
        success: false,
        message: '현재 비밀번호와 새 비밀번호를 숫자 4자리로 입력해주세요.',
      });
    }

    const gasUrl = getGasUrl();
    if (!gasUrl) {
      return res.status(500).json({
        success: false,
        message: 'Google Apps Script 연결이 설정되지 않았습니다.',
      });
    }

    const verifyResponse = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'verifyAdminPassword',
        password: currentPassword,
      }),
    });

    const verifyData = await verifyResponse.json().catch(() => ({}));

    if (
      !verifyResponse.ok ||
      verifyData?.success !== true ||
      verifyData?.authenticated !== true
    ) {
      return res.status(401).json({
        success: false,
        message: '현재 관리자 비밀번호가 일치하지 않습니다.',
      });
    }

    const saveResponse = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'saveAdminPassword',
        password: newPassword,
        adminToken,
      }),
    });

    const data = await saveResponse.json().catch(() => ({}));

    if (!saveResponse.ok || data?.success !== true) {
      return res.status(500).json({
        success: false,
        message: data?.message || '관리자 비밀번호 저장에 실패했습니다.',
      });
    }

    return res.json({
      success: true,
      message: '관리자 비밀번호가 저장되었습니다.',
    });
  } catch (error: any) {
    console.error('관리자 비밀번호 저장 실패:', error);
    return res.status(500).json({
      success: false,
      message: '관리자 비밀번호 저장에 실패했습니다.',
    });
  }
});

// 1. Posts Endpoints
app.get('/api/posts', async (req, res) => {
  try {
const gasUrl = getGasUrl();
    if (!gasUrl) {
      return res.json({ posts: [], total: 0 });
    }

    const { month, grade, classNum, search, after, viewerId } = req.query;

    // GAS에도 필터 조건을 그대로 전달한다.
    // GAS가 month/after를 처리하면 Vercel까지 전체 게시글을 가져오지 않아도 된다.
    const gasQuery = new URLSearchParams();
    if (month && month !== 'all') {
      gasQuery.set('month', String(month));
    }
    if (after) {
      gasQuery.set('after', String(after));
    }
    if (viewerId) {
      gasQuery.set('viewerId', String(viewerId));
    }

    const gasRequestUrl = gasQuery.toString()
      ? `${gasUrl}?${gasQuery.toString()}`
      : gasUrl;

    const response = await gasFetch(gasRequestUrl, {
      cache: 'no-store',
    });
    const data = await response.json();

    if (data.success !== true || !Array.isArray(data.posts)) throw new Error('GAS 게시글 조회 실패');
    const settings = settingsFromGas(data);
    const admin = req.query.student !== '1' && await verifyAdminTokenWithGas(getCookieValue(req, ADMIN_COOKIE_NAME));
    let list = visiblePosts(Array.isArray(data.posts) ? data.posts : [], settings, admin);
    // All-month race uses server-computed distinct counts; no cross-month identity linkage.
    const raceSets = new Map<string, Set<number>>();
    if (!month || month === 'all') for (const p of list) {
      const k = `${p.grade}-${p.classNum}`;
      if (!raceSets.has(k)) raceSets.set(k, new Set());
      raceSets.get(k)!.add(Number(p.studentNum));
    }
    const raceCounts = Object.fromEntries([...raceSets].map(([k, ids]) => [k, ids.size]));
    list = list.map(p => projectPost(p, settings, admin));

    // 실시간 확인용:
    // 특정 시간 이후에 작성된 새 글만 반환
    if (after) {
      const afterTime = new Date(String(after)).getTime();

      list = list.filter((p: Post) => {
        const createdTime = new Date(p.createdAt).getTime();
        return createdTime > afterTime;
      });
    }

    if (month && month !== 'all') {
      list = list.filter((p: Post) => p.month === Number(month));
    }

    if (grade && grade !== 'all') {
      list = list.filter((p: Post) => p.grade === Number(grade));
    }

    if (classNum && classNum !== 'all') {
      list = list.filter((p: Post) => p.classNum === Number(classNum));
    }

    if (search) {
      const q = String(search).toLowerCase();

      list = list.filter(
        (p: Post) =>
          (p.studentName || '').toLowerCase().includes(q) ||
          p.bookTitle.toLowerCase().includes(q) ||
          p.content.toLowerCase().includes(q) ||
          (p.bookAuthor && p.bookAuthor.toLowerCase().includes(q))
      );
    }

    list.sort(
      (a: Post, b: Post) =>
        new Date(b.createdAt).getTime() -
        new Date(a.createdAt).getTime()
    );

    const postsWithImageUrls = list.map((p: Post) => {
  const rawImageUrl = String(p.imageUrl || '');
  const rawReferenceImageUrl = String(p.referenceImageUrl || '');
  const match = String(p.id).match(/^gas-row-(\d+)$/);

  // 새 방식: GAS가 Drive의 일반 URL을 반환하면 브라우저가
  // Vercel을 거치지 않고 해당 URL에서 이미지를 직접 받는다.
  if (/^https?:\/\//i.test(rawImageUrl)) {
    return {
      ...p,
      imageUrl: rawImageUrl,
      referenceImageUrl: /^https?:\/\//i.test(rawReferenceImageUrl)
        ? rawReferenceImageUrl
        : '',
    };
  }

  // 기존 Base64 방식과의 호환:
  // 아직 마이그레이션되지 않은 과거 행만 기존 이미지 프록시를 사용한다.
  return {
    ...p,
    imageUrl:
      rawImageUrl && match
        ? `/api/posts/${match[1]}/image`
        : '',
    referenceImageUrl: /^https?:\/\//i.test(rawReferenceImageUrl)
      ? rawReferenceImageUrl
      : '',
  };
});

res.setHeader('Cache-Control', 'no-store');
res.json({
  posts: postsWithImageUrls,
  total: postsWithImageUrls.length,
  authenticated: admin,
  policyVersion: policyVersion(settings, admin),
  raceCounts,
});
  } catch (error: any) {
    console.error('Google Sheets posts load failed:', error);

    res.status(500).json({
      success: false,
      error: '게시글을 불러오지 못했습니다.',
      posts: [],
      total: 0,
    });
  }
});
app.get('/api/posts/:id/edit-history', async (req, res) => {
  try {
    const adminToken = await requireAdminSession(req, res);
    if (!adminToken) return;
    const gasUrl = getGasUrl();

    if (!gasUrl) {
      return res.status(500).json({
        success: false,
        history: [],
        message: 'Google Apps Script 연결이 설정되지 않았습니다.',
      });
    }

    const targetUrl =
      gasUrl +
      '?action=getPostEditHistory&id=' +
      encodeURIComponent(req.params.id) +
      '&adminToken=' +
      encodeURIComponent(adminToken);

    const response = await gasFetch(targetUrl, {
      cache: 'no-store',
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data?.success !== true) {
      return res.status(502).json({
        success: false,
        history: [],
        message:
          data?.message ||
          '게시글 수정 이력을 불러오지 못했습니다.',
      });
    }

    res.setHeader('Cache-Control', 'no-store');

    return res.json({
      success: true,
      history: Array.isArray(data.history)
        ? data.history
        : [],
    });
  } catch (error: any) {
    console.error('게시글 수정 이력 조회 실패:', error);

    return res.status(500).json({
      success: false,
      history: [],
      message: '게시글 수정 이력 조회 중 오류가 발생했습니다.',
    });
  }
});

app.get('/api/posts/:postId/comments/:commentId/edit-history', async (req, res) => {
  try {
    const adminToken = await requireAdminSession(req, res);
    if (!adminToken) return;
    const gasUrl = getGasUrl();

    if (!gasUrl) {
      return res.status(500).json({
        success: false,
        history: [],
        message: 'Google Apps Script 연결이 설정되지 않았습니다.',
      });
    }

    const targetUrl =
      gasUrl +
      '?action=getCommentEditHistory&postId=' +
      encodeURIComponent(req.params.postId) +
      '&commentId=' +
      encodeURIComponent(req.params.commentId) +
      '&adminToken=' +
      encodeURIComponent(adminToken);

    const response = await gasFetch(targetUrl, {
      cache: 'no-store',
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data?.success !== true) {
      return res.status(502).json({
        success: false,
        history: [],
        message:
          data?.message ||
          '댓글 수정 이력을 불러오지 못했습니다.',
      });
    }

    res.setHeader('Cache-Control', 'no-store');

    return res.json({
      success: true,
      history: Array.isArray(data.history)
        ? data.history
        : [],
    });
  } catch (error: any) {
    console.error('댓글 수정 이력 조회 실패:', error);

    return res.status(500).json({
      success: false,
      history: [],
      message: '댓글 수정 이력 조회 중 오류가 발생했습니다.',
    });
  }
});

app.get('/api/posts/:row/image', async (req, res) => {
  try {
    const row = req.params.row;
    const admin = req.query.student !== '1' && await verifyAdminTokenWithGas(getCookieValue(req, ADMIN_COOKIE_NAME));
    if (!await visiblePostContext(`gas-row-${row}`, res, admin)) return;

    const gasUrl = getGasUrl();

    if (!gasUrl) {
      return res.status(404).send('Image not found');
    }

    const imageQuery = new URLSearchParams({action: 'getPostImage', row});
    if (admin) imageQuery.set('adminToken', getCookieValue(req, ADMIN_COOKIE_NAME));
    const response = await gasFetch(`${gasUrl}?${imageQuery.toString()}`);

    const data = await response.json();

    if (!data.success || !data.imageUrl) {
      return res.status(404).send('Image not found');
    }

    const imageUrl = String(data.imageUrl);

    if (imageUrl.startsWith('data:image/')) {
      const matches = imageUrl.match(
        /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/
      );

      if (!matches) {
        return res.status(400).send('Invalid image');
      }

      const mimeType = matches[1];
      const buffer = Buffer.from(matches[2], 'base64');

      res.setHeader('Content-Type', mimeType);
      res.setHeader(
        'Cache-Control',
        'private, no-store'
      );

      return res.send(buffer);
    }

    return res.redirect(imageUrl);

  } catch (error) {
    console.error('Image load failed:', error);
    return res.status(500).send('Image load failed');
  }
});

app.post('/api/posts', async (req, res) => {
  try {
    const postData = req.body;
    const targetMonth = Number(postData.month) || 9;

    const settings = await readSettings();
    const challenge = settings.find(c => c.month === targetMonth);
    if (!challenge || !getChallengeMonthStatus(challenge).canSubmit) {
      return res.status(400).json({ success: false, message: '현재 등록할 수 없는 챌린지입니다.' });
    }

    const newPost: Post = {
      id: `post-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      grade: Number(postData.grade) || 1,
      classNum: Number(postData.classNum) || 1,
      studentNum: Number(postData.studentNum) || 1,
      studentName: String(postData.studentName).trim(),
      bookTitle: String(postData.bookTitle).trim(),
      bookAuthor: postData.bookAuthor ? String(postData.bookAuthor).trim() : undefined,
      content: String(postData.content).trim(),
      imageUrl: postData.imageUrl || 'https://images.unsplash.com/photo-1544716278-ca5e3f4abd8c?auto=format&fit=crop&w=800&q=80',
      referenceImageUrl: postData.referenceImageUrl || '',
      month: targetMonth,
      challengeTitle: postData.challengeTitle || '첫문장 챌린지',
      likes: 0,
      comments: [],
      createdAt: new Date().toISOString(),
      syncedToGas: false,
      password: postData.password ? String(postData.password).trim() : '1234',
    };

    const synced = await syncPostToGas(newPost);

    if (!synced) {
      return res.status(502).json({
        success: false,
        message: '글이 스프레드시트에 저장되지 않았습니다. 잠시 후 다시 시도해주세요.',
      });
    }

    postsStore.unshift(newPost);

    return res.status(201).json({
      success: true,
      post: visiblePosts([newPost], synced, false).length ? projectPost(newPost, synced) : undefined,
      message: '글이 안전하게 저장되었습니다.',
    });
  } catch (error: any) {
    console.error('Post creation error:', error);
    res.status(500).json({ success: false, error: error.message || '글 등록 실패' });
  }
});

// Student post edit actions are persisted through Google Apps Script.
app.post('/api/posts/:id/verify-password', async (req, res) => {
  try {
    const ctx = await visiblePostContext(req.params.id, res);
    if (!ctx) return;
    const gasUrl = getGasUrl();
    if (!gasUrl) {
      return res.status(500).json({ success: false, matched: false, message: 'Google Apps Script 연결이 설정되지 않았습니다.' });
    }

    const response = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'verifyPostPassword',
        id: req.params.id,
        password: req.body?.password,
      }),
    });

    const data = await response.json().catch(() => ({}));
    return res.status(data?.success ? 200 : 400).json({ success: data?.success === true, matched: data?.matched === true });
  } catch (error: any) {
    console.error('게시글 확인 실패:', error);
    return res.status(500).json({ success: false, matched: false, message: '게시글 확인 중 오류가 발생했습니다.' });
  }
});

app.put('/api/posts/:id', async (req, res) => {
  try {
    const ctx = await visiblePostContext(req.params.id, res);
    if (!ctx) return;
    if (req.body?.isAdmin) {
      return res.status(403).json({ success: false, message: '관리자는 게시글 수정 기능을 사용하지 않습니다.' });
    }

    const gasUrl = getGasUrl();
    if (!gasUrl) {
      return res.status(500).json({ success: false, message: 'Google Apps Script 연결이 설정되지 않았습니다.' });
    }

    const response = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'updatePost',
        id: req.params.id,
        password: req.body?.password,
        updateData: {
          grade: ctx.post.grade, classNum: ctx.post.classNum, studentNum: ctx.post.studentNum, studentName: ctx.post.studentName,
          ...Object.fromEntries(['grade', 'classNum', 'studentNum', 'studentName', 'bookTitle', 'bookAuthor', 'content', 'imageUrl', 'referenceImageUrl', 'newPassword'].filter(k => req.body?.updateData?.[k] !== undefined).map(k => [k, req.body.updateData[k]])),
          ...(!identityVisible(ctx.settings.find(c => c.month === ctx.post.month)) ? {
            grade: ctx.post.grade, classNum: ctx.post.classNum,
            studentNum: ctx.post.studentNum, studentName: ctx.post.studentName,
          } : {}),
        },
      }),
    });

    const data = await response.json().catch(() => ({}));

    if (!data?.success || !data?.post) {
      return res.status(400).json({
        success: false,
        message: data?.message || '게시글 수정에 실패했습니다.',
      });
    }

    const currentSettings = settingsFromGas(data);
    const updated = { ...data.post, month: ctx.post.month };
    return res.json({ success: true, post: visiblePosts([updated], currentSettings, false).length
      ? projectPost(updated, currentSettings) : { id: req.params.id, month: ctx.post.month } });
  } catch (error: any) {
    console.error('게시글 수정 실패:', error);
    return res.status(500).json({ success: false, message: '게시글 수정 중 오류가 발생했습니다.' });
  }
});

app.delete('/api/posts/:id', async (req, res) => {
  try {
    const gasUrl = getGasUrl();
    if (!gasUrl) {
      return res.status(500).json({ success: false, message: 'Google Apps Script 연결이 설정되지 않았습니다.' });
    }

    const isAdminDelete = req.body?.isAdmin === true;
    let adminToken = '';

    if (isAdminDelete) {
      const verifiedToken = await requireAdminSession(req, res);
      if (!verifiedToken) return;
      adminToken = verifiedToken;
    }

    const ctx = await visiblePostContext(req.params.id, res, !!adminToken);
    if (!ctx) return;
    const action = isAdminDelete ? 'deletePost' : 'deletePostStudent';

    const response = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action,
        id: req.params.id,
        password: req.body?.password,
        adminToken,
      }),
    });

    const data = await response.json().catch(() => ({}));

    if (!data?.success) {
      return res.status(400).json({
        success: false,
        message: data?.message || '게시글 삭제에 실패했습니다.',
      });
    }

    return res.json({ success: true });
  } catch (error: any) {
    console.error('게시글 삭제 실패:', error);
    return res.status(500).json({ success: false, message: '게시글 삭제 중 오류가 발생했습니다.' });
  }
});

app.post('/api/posts/:id/like', async (req, res) => {
  try {
    const ctx = await visiblePostContext(req.params.id, res);
    if (!ctx) return;
    const gasUrl = getGasUrl();

    if (!gasUrl) {
      return res.status(500).json({
        success: false,
        message: 'Google Apps Script 연결이 설정되지 않았습니다.',
      });
    }

    const response = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'likePost',
        id: req.params.id,
        viewerId: req.body?.viewerId,
      }),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data?.success !== true) {
      return res.status(400).json({
        success: false,
        message: data?.message || '좋아요 저장에 실패했습니다.',
      });
    }

    return res.json({
      success: true,
      id: req.params.id,
      likes: Number(data.likes) || 0,
      liked: data.liked === true,
    });
  } catch (error: any) {
    console.error('좋아요 저장 실패:', error);

    return res.status(500).json({
      success: false,
      message: '좋아요 저장 중 오류가 발생했습니다.',
    });
  }
});

app.post('/api/posts/:id/comment', async (req, res) => {
  try {
    const ctx = await visiblePostContext(req.params.id, res);
    if (!ctx) return;
    const gasUrl = getGasUrl();

    if (!gasUrl) {
      return res.status(500).json({
        success: false,
        message: 'Google Apps Script 연결이 설정되지 않았습니다.',
      });
    }

    const response = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'addComment',
        id: req.params.id,
        author: req.body?.author,
        text: req.body?.text,
        gradeClass: req.body?.gradeClass || '',
        password: req.body?.password,
      }),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data?.success !== true || !Array.isArray(data?.comments)) {
      return res.status(400).json({
        success: false,
        message: data?.message || '댓글 저장에 실패했습니다.',
      });
    }

    return res.json({
      success: true,
      id: req.params.id,
      comment: data.comment && visiblePosts([ctx.post], settingsFromGas(data), false).length ? publicComment(data.comment, identityVisible(settingsFromGas(data).find(c => c.month === ctx.post.month))) : undefined,
      comments: visiblePosts([ctx.post], settingsFromGas(data), false).length ? data.comments.map((c: any) => publicComment(c, identityVisible(settingsFromGas(data).find(m => m.month === ctx.post.month)))) : [],
    });
  } catch (error: any) {
    console.error('댓글 저장 실패:', error);

    return res.status(500).json({
      success: false,
      message: '댓글 저장 중 오류가 발생했습니다.',
    });
  }
});

app.put('/api/posts/:postId/comments/:commentId', async (req, res) => {
  try {
    const ctx = await visiblePostContext(req.params.postId, res);
    if (!ctx) return;
    const gasUrl = getGasUrl();

    if (!gasUrl) {
      return res.status(500).json({
        success: false,
        message: 'Google Apps Script 연결이 설정되지 않았습니다.',
      });
    }

    const response = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'updateComment',
        id: req.params.postId,
        commentId: req.params.commentId,
        text: req.body?.text,
        password: req.body?.password,
      }),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data?.success !== true || !Array.isArray(data?.comments)) {
      return res.status(400).json({
        success: false,
        message: data?.message || '댓글 수정에 실패했습니다.',
      });
    }

    return res.json({
      success: true,
      comments: visiblePosts([ctx.post], settingsFromGas(data), false).length ? data.comments.map((c: any) => publicComment(c, identityVisible(settingsFromGas(data).find(m => m.month === ctx.post.month)))) : [],
    });
  } catch (error: any) {
    console.error('댓글 수정 실패:', error);

    return res.status(500).json({
      success: false,
      message: '댓글 수정 중 오류가 발생했습니다.',
    });
  }
});

app.delete('/api/posts/:postId/comments/:commentId', async (req, res) => {
  try {
    const gasUrl = getGasUrl();

    if (!gasUrl) {
      return res.status(500).json({
        success: false,
        message: 'Google Apps Script 연결이 설정되지 않았습니다.',
      });
    }

    const isAdminDelete = req.body?.isAdmin === true;
    let adminToken = '';

    if (isAdminDelete) {
      const verifiedToken = await requireAdminSession(req, res);
      if (!verifiedToken) return;
      adminToken = verifiedToken;
    }

    const ctx = await visiblePostContext(req.params.postId, res, !!adminToken);
    if (!ctx) return;
    const action =
      isAdminDelete
        ? 'deleteCommentAdmin'
        : 'deleteCommentStudent';

    const response = await gasFetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action,
        id: req.params.postId,
        commentId: req.params.commentId,
        password: req.body?.password || '',
        adminToken,
      }),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data?.success !== true || !Array.isArray(data?.comments)) {
      return res.status(400).json({
        success: false,
        message: data?.message || '댓글 삭제에 실패했습니다.',
      });
    }

    return res.json({
      success: true,
      comments: data.comments.map((c: any) => publicComment(c, !!adminToken || identityVisible(settingsFromGas(data).find(m => m.month === ctx.post.month)))),
    });
  } catch (error: any) {
    console.error('댓글 삭제 실패:', error);

    return res.status(500).json({
      success: false,
      message: '댓글 삭제 중 오류가 발생했습니다.',
    });
  }
});

// 4. Student Roster Management & Status Cross-Check
app.get('/api/roster', async (req, res) => {
  const { grade, classNum, currentMonth } = req.query;
  const selectedMonth = currentMonth ? Number(currentMonth) : 9;

  const admin = req.query.student !== '1' && await verifyAdminTokenWithGas(getCookieValue(req, ADMIN_COOKIE_NAME));
  const publicRoster = (rows: StudentRosterItem[]) => {
    if (admin) return rows;
    const counts = new Map<string, number>();
    for (const r of rows) {
      const key = `${r.grade}-${r.classNum}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return [...counts].sort().flatMap(([key, count]) => {
      const [grade, classNum] = key.split('-').map(Number);
      return Array.from({ length: count }, (_, i) => ({ id: `class-${key}-slot-${i}`, grade, classNum }));
    });
  };
  try {

    // Google Apps Script에서 저장된 학생 명부 불러오기
const gasUrl = getGasUrl();
    let rosterFromGas: StudentRosterItem[] = [];

    if (gasUrl) {
      const response = await gasFetch(gasUrl + '?action=getRoster');

      if (response.ok) {
        const data = await response.json();

        if (data.success && Array.isArray(data.roster)) {
          rosterFromGas = data.roster;
        }
      }
    }

    // GAS에 명부가 없으면 현재 서버 메모리 명부 사용
    const baseRoster =
      rosterFromGas.length > 0 ? rosterFromGas : rosterStore;

    const activePosts = postsStore.filter(p => !p.isDeleted);

    const enrichedRoster = baseRoster.map(student => {
      const studentSubmissions = activePosts.filter(p =>
        p.grade === student.grade &&
        p.classNum === student.classNum &&
        (
          p.studentNum === student.studentNum ||
          (p.studentName || '').trim() === student.name.trim()
        )
      );

      const submittedMonths = Array.from(
        new Set(studentSubmissions.map(p => p.month))
      );

      const hasSubmittedCurrent = studentSubmissions.some(
        p => p.month === selectedMonth
      );

      const lastSub = studentSubmissions[0];

      return {
        ...student,
        submissionCount: studentSubmissions.length,
        submittedMonths,
        hasSubmittedCurrentMonth: hasSubmittedCurrent,
        lastSubmittedAt: lastSub ? lastSub.createdAt : undefined,
      };
    });

    let filtered = enrichedRoster;

    if (grade && grade !== 'all') {
      filtered = filtered.filter(
        s => s.grade === Number(grade)
      );
    }

    if (classNum && classNum !== 'all') {
      filtered = filtered.filter(
        s => s.classNum === Number(classNum)
      );
    }

    res.json({
      roster: publicRoster(filtered),
      totalCount: filtered.length,
      submittedCount: filtered.filter(
        s => s.hasSubmittedCurrentMonth
      ).length,
      unsubmittedCount: filtered.filter(
        s => !s.hasSubmittedCurrentMonth
      ).length,
    });
  } catch (error) {
    console.error('학생 명부 불러오기 실패:', error);

    // GAS 연결에 문제가 있어도 기존 서버 명부로 동작하도록 유지
    const activePosts = postsStore.filter(p => !p.isDeleted);

    const fallbackRoster = rosterStore.map(student => {
      const studentSubmissions = activePosts.filter(p =>
        p.grade === student.grade &&
        p.classNum === student.classNum &&
        (
          p.studentNum === student.studentNum ||
          (p.studentName || '').trim() === student.name.trim()
        )
      );

      const submittedMonths = Array.from(
        new Set(studentSubmissions.map(p => p.month))
      );

      const hasSubmittedCurrent = studentSubmissions.some(
        p => p.month === selectedMonth
      );

      const lastSub = studentSubmissions[0];

      return {
        ...student,
        submissionCount: studentSubmissions.length,
        submittedMonths,
        hasSubmittedCurrentMonth: hasSubmittedCurrent,
        lastSubmittedAt: lastSub ? lastSub.createdAt : undefined,
      };
    });

    res.json({
      roster: publicRoster(fallbackRoster),
      totalCount: fallbackRoster.length,
      submittedCount: fallbackRoster.filter(
        s => s.hasSubmittedCurrentMonth
      ).length,
      unsubmittedCount: fallbackRoster.filter(
        s => !s.hasSubmittedCurrentMonth
      ).length,
    });
  }
});

app.post('/api/roster', async (req, res) => {
  try {
    const adminToken = await requireAdminSession(req, res);
    if (!adminToken) return;
    const { students } = req.body;

    if (!Array.isArray(students)) {
      return res.status(400).json({
        success: false,
        message: '학생 명부 데이터가 올바르지 않습니다.',
      });
    }

    const normalizedStudents: StudentRosterItem[] = students.map(
      (s, idx) => ({
        id:
          s.id ||
          `s-${s.grade}-${s.classNum}-${s.studentNum || idx + 1}`,
        grade: Number(s.grade) || 1,
        classNum: Number(s.classNum) || 1,
        studentNum: Number(s.studentNum) || idx + 1,
        name: String(s.name || '').trim(),
      })
    );

    // 서버 메모리에도 즉시 반영
    rosterStore.length = 0;
    rosterStore.push(...normalizedStudents);

    // Google Apps Script에도 영구 저장
const gasUrl = getGasUrl();
    if (!gasUrl) {
      return res.status(500).json({
        success: false,
        message: 'Google Apps Script 연결이 설정되지 않았습니다.',
      });
    }

    const response = await gasFetch(gasUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        action: 'saveRoster',
        students: normalizedStudents,
        adminToken,
      }),
    });

    const data = await response.json();

    if (!response.ok || !data.success) {
      return res.status(500).json({
        success: false,
        message:
          data.message ||
          data.error ||
          'Google Sheets에 학생 명부를 저장하지 못했습니다.',
      });
    }

    res.json({
      success: true,
      count: normalizedStudents.length,
    });
  } catch (error) {
    console.error('학생 명부 저장 실패:', error);

    res.status(500).json({
      success: false,
      message: '학생 명부 저장에 실패했습니다.',
    });
  }
});
// 5. GAS Web App Configuration & Webhook Proxy
app.get('/api/gas/config', async (req, res) => {
  const adminToken = await requireAdminSession(req, res);
  if (!adminToken) return;
  res.json(gasConfigStore);
});

app.post('/api/gas/config', async (req, res) => {
  const adminToken = await requireAdminSession(req, res);
  if (!adminToken) return;

  const { webAppUrl, adminEmail, sheetName, autoEmailAlert } = req.body;
  if (webAppUrl !== undefined) gasConfigStore.webAppUrl = String(webAppUrl).trim();
  if (adminEmail !== undefined) gasConfigStore.adminEmail = String(adminEmail).trim();
  if (sheetName !== undefined) gasConfigStore.sheetName = String(sheetName).trim();
  if (autoEmailAlert !== undefined) gasConfigStore.autoEmailAlert = Boolean(autoEmailAlert);
  gasConfigStore.lastSyncedAt = new Date().toISOString();
  res.json({ success: true, config: gasConfigStore });
});

app.post('/api/gas/test-webhook', async (req, res) => {
  const adminToken = await requireAdminSession(req, res);
  if (!adminToken) return;

  const { webAppUrl } = req.body;
  const targetUrl = webAppUrl || gasConfigStore.webAppUrl;

  if (!targetUrl) {
    return res.status(400).json({ success: false, message: 'Google Apps Script Web App URL을 입력해주세요.' });
  }

  try {
    const response = await gasFetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'ping',
        testTime: new Date().toISOString(),
        adminEmail: gasConfigStore.adminEmail,
      }),
    });

    const data = await response.text();
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      json = { raw: data };
    }

    if (!response.ok || json?.success !== true) return res.status(502).json({ success: false, message: json?.message || 'GAS 연결 실패' });
    res.json({ success: true, message: 'GAS Web App 통신 성공!', data: json });
  } catch (err: any) {
    console.error('GAS webhook test failed:', err);
    res.status(500).json({ success: false, message: '연결 실패: ' + (err.message || '네트워크 오류') });
  }
});

// Full Batch GAS Sync Proxy (bypasses browser CORS and sends photos to Google Sheets)
app.post('/api/gas/sync', async (req, res) => {
  const adminToken = await requireAdminSession(req, res);
  if (!adminToken) return;

  const { webAppUrl, sheetName, posts } = req.body;
  const targetUrl = webAppUrl || gasConfigStore.webAppUrl;

  if (!targetUrl) {
    return res.status(400).json({ success: false, message: 'Google Apps Script Web App URL을 설정해주세요.' });
  }

  const postsToSend = Array.isArray(posts) ? posts : [];
  if (!postsToSend.length) return res.status(400).json({ success: false, message: '동기화할 게시글이 없습니다.' });

  try {
    const response = await gasFetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'syncPosts',
        adminToken,
        sheetName: sheetName || gasConfigStore.sheetName || '독서챌린지_기록',
        posts: postsToSend,
        adminEmail: gasConfigStore.adminEmail,
      }),
    });

    const data = await response.text();
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      json = { raw: data };
    }

    if (!response.ok || json?.success !== true) return res.status(502).json({ success: false, message: json?.message || 'GAS 동기화 실패' });
    gasConfigStore.lastSyncedAt = new Date().toISOString();
    res.json({ success: true, count: json.count ?? 0 });
  } catch (err: any) {
    console.error('GAS sync error:', err);
    res.status(500).json({ success: false, message: '스프레드시트 동기화 실패: ' + (err.message || '네트워크 오류') });
  }
});

// 6. Challenge Configuration Endpoints (Lock/Open/Admin Override)
app.get('/api/challenges', async (req, res) => {
  try {
    const [settings, admin] = await Promise.all([readSettings(), req.query.student === '1' ? false : verifyAdminTokenWithGas(getCookieValue(req, ADMIN_COOKIE_NAME))]);
    res.json({ authenticated: admin, challenges: admin ? settings : settings.map(publicChallenge), policyVersion: policyVersion(settings, admin) });
  } catch {
    res.status(503).json({ success: false, message: '챌린지 설정을 확인할 수 없습니다.' });
  }
});

async function persistChallenges(req: express.Request, res: express.Response, reset = false) {
  const adminToken = await requireAdminSession(req, res);
  if (!adminToken) return;
  const challenges = reset ? CHALLENGE_MONTHS.map(c => ({ ...c, showStudentIdentity: false })) : req.body?.challenges;
  if (!Array.isArray(challenges) || challenges.length !== CHALLENGE_MONTHS.length ||
      CHALLENGE_MONTHS.some(c => challenges.filter(v => v?.month === c.month).length !== 1) ||
      challenges.some(c => !['auto', 'force_open', 'force_closed', 'force_hidden'].includes(c.adminOverride || 'auto') ||
        typeof c.title !== 'string' || typeof c.missionDescription !== 'string' || !Array.isArray(c.tips) ||
        (c.showStudentIdentity !== undefined && typeof c.showStudentIdentity !== 'boolean'))) {
    return res.status(400).json({ success: false, message: '챌린지 설정 형식이 올바르지 않습니다.' });
  }
  try {
    const data = await (await gasFetch(getGasUrl(), {
      method: 'POST', body: JSON.stringify({ action: 'rcSaveSettings', adminToken, challenges }),
    })).json();
    if (data.success !== true) throw new Error('저장 실패');
    const saved = settingsFromGas(data);
    return res.json({ success: true, authenticated: true, challenges: saved, policyVersion: policyVersion(saved, true) });
  } catch {
    return res.status(503).json({ success: false, message: 'GAS에 설정을 영구 저장하지 못했습니다.' });
  }
}
app.put('/api/challenges', (req, res) => persistChallenges(req, res));
app.post('/api/challenges/reset', (req, res) => persistChallenges(req, res, true));

// ---------------- VITE MIDDLEWARE & SERVER STARTUP ----------------

async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    // 배포 환경: 빌드된 파일 사용
    const distPath = path.join(process.cwd(), 'dist');

    app.use(express.static(distPath));

    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
} else {
  const { createServer: createViteServer } = await import('vite');

  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: 'spa',
  });

  app.use(vite.middlewares);
}

  if (!process.env.VERCEL) {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(
        `[독서 챌린지 Full-Stack Server] running on http://localhost:${PORT}`
      );
    });
  }
}

startServer();

export default app;
