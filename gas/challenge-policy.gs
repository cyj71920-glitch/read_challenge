// Integrated Code.gs also inserts rcPolicyCheckMutation_ inside the existing POST lock.
// Leave all existing GAS functions, Sheets, Drive migration and triggers intact.
// Set RC_PROXY_SECRET in Apps Script Script Properties (same as Vercel GAS_PROXY_SECRET).
// No requests from an untrusted browser may reach the legacy handlers.
function rcPolicyJson_(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}
function rcPolicySettings_() {
  var raw = PropertiesService.getScriptProperties().getProperty('RC_CHALLENGE_SETTINGS_V1');
  if (!raw) return null;
  return JSON.parse(Utilities.ungzip(Utilities.newBlob(Utilities.base64Decode(raw), 'application/gzip')).getDataAsString('UTF-8'));
}
function rcPolicyEnvelope_(data) {
  data.rcPolicyVersion = 1;
  data.rcSettings = rcPolicySettings_();
  return rcPolicyJson_(data);
}
function rcPolicyLegacyPost_(data) {
  return JSON.parse(rcLegacyDoPost({ postData: { contents: JSON.stringify(data), type: 'application/json' } }).getContent());
}
function rcPolicyAdmin_(token) {
  if (!token) return false;
  var result = rcPolicyLegacyPost_({ action: 'verifyAdminSession', adminToken: token });
  return result.success === true && result.authenticated === true;
}
function rcPolicySave_(data) {
  if (!rcPolicyAdmin_(data.adminToken)) return rcPolicyJson_({ success: false });
  var list = data.challenges;
  if (!Array.isArray(list) || list.length !== 4 ||
      [9, 10, 11, 12].some(function(m) { return list.filter(function(c) { return c.month === m; }).length !== 1; }) ||
      list.some(function(c) {
        return ['auto', 'force_open', 'force_closed', 'force_hidden'].indexOf(c.adminOverride || 'auto') < 0 ||
          (c.showStudentIdentity !== undefined && typeof c.showStudentIdentity !== 'boolean');
      })) return rcPolicyJson_({ success: false });
  var encoded = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(JSON.stringify(list), 'application/json')).getBytes());
  // One property is an atomic write; respect the Apps Script per-value limit.
  if (encoded.length > 8500) return rcPolicyJson_({ success: false, message: '설정 용량 초과' });
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    PropertiesService.getScriptProperties().setProperty('RC_CHALLENGE_SETTINGS_V1', encoded);
  } finally {
    lock.releaseLock();
  }
  return rcPolicyJson_({ success: true, rcPolicyVersion: 1, rcSettings: list });
}
function rcPolicyPostContext_(id) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('독서챌린지_기록');
  if (!sheet || sheet.getLastRow() < 2) return null;
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var row = findPostRowById(sheet, id);
  if (row < 2 || row > sheet.getLastRow()) return null;
  var r = sheet.getRange(row, 1, 1, 7).getValues()[0];
  var deletedColumn = headers.indexOf('삭제여부') + 1;
  var deleted = deletedColumn ? sheet.getRange(row, deletedColumn).getValue() : false;
  return { id: String(id), month: Number(r[1]) || 9, grade: Number(r[3]) || 1,
    classNum: Number(r[4]) || 1, studentNum: Number(r[5]) || 1, studentName: String(r[6] || '').trim(),
    isDeleted: deleted === true || String(deleted).toLowerCase() === 'true' };
}
// Match the server's automatic monthly visibility (Korea time).
function rcPolicyForMonth_(month, now) {
  var m = Number(month);
  if ([9, 10, 11, 12].indexOf(m) === -1) return { visible: false, submit: false, identity: false };
  var settings = rcPolicySettings_();
  var c = settings && settings.filter(function(item) { return item.month === m; })[0];
  var override = c ? (c.adminOverride || 'auto') : 'auto';
  var koreaMonth = Number(Utilities.formatDate(now || new Date(), 'Asia/Seoul', 'M'));
  return {
    visible: override === 'force_open' || override === 'force_closed' || (override === 'auto' && m <= koreaMonth),
    submit: override === 'force_open' || (override === 'auto' && m === koreaMonth),
    identity: !!(c && c.showStudentIdentity === true)
  };
}
function rcPolicyCheckMutation_(data, sheet) {
  var action = String(data.action || '').trim();
  if (action === 'submitPost') {
    if (!data.post || !rcPolicyForMonth_(data.post.month).submit) {
      return { success: false, message: '현재 등록할 수 없는 챌린지입니다.' };
    }
  }
  var studentActions = ['verifyPostPassword', 'updatePost', 'deletePostStudent', 'likePost',
    'addComment', 'updateComment', 'deleteCommentStudent'];
  if (studentActions.indexOf(action) !== -1) {
    var row = findPostRowById(sheet, data.id);
    if (row < 2 || row > sheet.getLastRow()) return { success: false, message: '게시글을 찾을 수 없습니다.' };
    var policy = rcPolicyForMonth_(Number(sheet.getRange(row, 2).getValue()) || 9);
    if (!policy.visible) return { success: false, message: '비공개 게시글입니다.' };
    if (action === 'updatePost' && !policy.identity && data.updateData) {
      // Preserve the actual sheet values, including when a setting changes mid-edit.
      delete data.updateData.grade;
      delete data.updateData.classNum;
      delete data.updateData.studentNum;
      delete data.updateData.studentName;
    }
  }
  return null;
}
function doGet(e) {
  // Previously public GAS endpoints must not bypass the web app privacy controls.
  return rcPolicyJson_({ success: false, message: 'Unauthorized' });
}
function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);
    var secret = PropertiesService.getScriptProperties().getProperty('RC_PROXY_SECRET');
    if (!secret || secret.length < 32 || data.rcProxySecret !== secret)
      return rcPolicyJson_({ success: false, message: 'Unauthorized' });
    delete data.rcProxySecret;
    if (data.action === 'rcGetSettings') return rcPolicyEnvelope_({ success: true });
    if (data.action === 'rcSaveSettings') return rcPolicySave_(data);
    if (data.action === 'rcPostContext') return rcPolicyEnvelope_({ success: true, postContext: rcPolicyPostContext_(data.id) });
    if (data.action === 'rcProxyGet') {
      var query = data.query || {};
      if (query.action === 'getPostImage') {
        var lock = LockService.getScriptLock();
        lock.waitLock(10000);
        try {
          var imageContext = rcPolicyPostContext_('gas-row-' + String(query.row || ''));
          if (!imageContext || imageContext.isDeleted ||
              (!rcPolicyForMonth_(imageContext.month).visible && !isValidAdminSession(query.adminToken))) {
            return rcPolicyJson_({ success: false, imageUrl: '' });
          }
          return rcLegacyDoGet({ parameter: query });
        } finally {
          lock.releaseLock();
        }
      }
      var result = rcLegacyDoGet({ parameter: query }).getContent();
      if (!query.action) return rcPolicyEnvelope_(JSON.parse(result));
      return rcPolicyJson_(JSON.parse(result));
    }
    if (['verifyAdminPassword', 'verifyAdminSession', 'logoutAdmin', 'saveRoster', 'saveAdminPassword',
        'verifyPostPassword', 'updatePost', 'deletePostStudent', 'likePost', 'addComment', 'updateComment',
        'deleteCommentStudent', 'deleteCommentAdmin', 'deletePost', 'ping', 'submitPost', 'syncPosts']
        .indexOf(String(data.action || '')) === -1) return rcPolicyJson_({ success: false, message: 'Unknown action' });
    return rcPolicyEnvelope_(rcPolicyLegacyPost_(data));
  } catch (err) {
    return rcPolicyJson_({ success: false, message: 'GAS 처리 실패' });
  }
}
