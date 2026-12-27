import type { ChallengeMonthInfo, CommentItem, Post } from '../types.ts';
import { getChallengeMonthStatus } from '../utils/challengeDate.ts';

export function publicChallenge(challenge: ChallengeMonthInfo): ChallengeMonthInfo {
  if (getChallengeMonthStatus(challenge).canViewMission) return challenge;
  return {
    ...challenge, title: `${challenge.month}월 챌린지`, subtitle: '', theme: '',
    badge: '', missionDescription: '', tips: [], sampleImage: '', missionKeywords: undefined,
  };
}

export function identityVisible(challenge?: ChallengeMonthInfo): boolean {
  return challenge?.showStudentIdentity === true;
}

export function publicComment(comment: CommentItem, showIdentity: boolean): CommentItem {
  return {
    id: comment.id, author: showIdentity ? comment.author : '익명',
    gradeClass: showIdentity ? comment.gradeClass : String(comment.gradeClass || '').match(/^\s*\d+학년\s*\d+반\s*$/)?.[0],
    text: comment.text, createdAt: comment.createdAt,
    isEdited: comment.isEdited, editedAt: comment.editedAt,
  };
}

// Whitelist fields rather than forwarding raw GAS rows (PINs, history and unknown
// metadata must not leak even when names are public).
export function serializePost(post: Post, showIdentity: boolean, participantKey?: string): Post {
  return {
    id: post.id, grade: post.grade, classNum: post.classNum,
    ...(showIdentity ? { studentNum: post.studentNum, studentName: post.studentName } : {}),
    identityHidden: !showIdentity, participantKey,
    bookTitle: post.bookTitle, bookAuthor: post.bookAuthor, content: post.content,
    imageUrl: post.imageUrl, referenceImageUrl: post.referenceImageUrl,
    month: post.month, challengeTitle: post.challengeTitle, likes: post.likes,
    liked: post.liked, comments: (post.comments || []).map(c => publicComment(c, showIdentity)),
    createdAt: post.createdAt, syncedToGas: post.syncedToGas, isDeleted: post.isDeleted,
    isEdited: post.isEdited, editedAt: post.editedAt,
  } as Post;
}

export function visiblePosts(posts: Post[], challenges: ChallengeMonthInfo[], admin: boolean) {
  return posts.filter(p => !p.isDeleted && (admin || challenges.some(c => c.month === p.month && getChallengeMonthStatus(c).canViewPosts)));
}
