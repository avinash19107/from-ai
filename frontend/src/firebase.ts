import { initializeApp } from 'firebase/app';
import {
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getFirestore,
  initializeFirestore,
  onSnapshot,
  orderBy,
  persistentLocalCache,
  persistentMultipleTabManager,
  query,
  setDoc,
  updateDoc,
  type Firestore,
} from 'firebase/firestore';
import type { ChatMessage, ConversationDetail, ConversationSummary } from './types';

const env = (import.meta as unknown as { env?: Record<string, string> }).env || {};

const firebaseConfig = {
  apiKey: env.VITE_FIREBASE_API_KEY || 'AIzaSyCzy-arH2dzA9sgXLsgyzxl5Lvt18uX4vs',
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || 'from-ai-1b3fd.firebaseapp.com',
  projectId: env.VITE_FIREBASE_PROJECT_ID || 'from-ai-1b3fd',
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || 'from-ai-1b3fd.firebasestorage.app',
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || '747108245057',
  appId: env.VITE_FIREBASE_APP_ID || '1:747108245057:web:ce195f97fda57abf03f0c0',
};

const firebaseApp = initializeApp(firebaseConfig);
export const auth = getAuth(firebaseApp);

let dbInstance: Firestore;
try {
  dbInstance = initializeFirestore(firebaseApp, {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager(),
    }),
  });
} catch {
  dbInstance = getFirestore(firebaseApp);
}
export const db = dbInstance;

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function subscribeAuth(
  cb: (user: User | null) => void,
  onError?: (msg: string) => void
): () => void {
  let active = true;
  let unsubAuth: (() => void) | null = null;

  // Wait for any pending redirect result first so we never flash the sign-in screen mid-redirect
  getRedirectResult(auth)
    .then(res => {
      if (active && res?.user) cb(res.user);
    })
    .catch(err => {
      if (active && onError) {
        const msg = err instanceof Error ? err.message : String(err);
        onError(msg);
      }
    })
    .finally(() => {
      if (!active) return;
      unsubAuth = onAuthStateChanged(auth, user => {
        if (active) cb(user);
      });
    });

  return () => {
    active = false;
    unsubAuth?.();
  };
}

export async function signInWithGoogle(): Promise<User | null> {
  try {
    const result = await signInWithPopup(auth, googleProvider);
    return result.user;
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || '';
    if (code === 'auth/popup-blocked') {
      throw new Error(
        'Popup was blocked by your browser. Click the blocked-popup icon in the address bar to allow popups for this site, then try again.'
      );
    }
    if (code === 'auth/unauthorized-domain') {
      throw new Error(
        `Add "${window.location.hostname}" to Firebase Authentication → Settings → Authorized domains.`
      );
    }
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      throw new Error('Sign-in popup was closed. Please try again.');
    }
    if (code === 'auth/operation-not-supported-in-this-environment') {
      await signInWithRedirect(auth, googleProvider);
      return null;
    }
    throw err;
  }
}

export async function signOutGoogle(): Promise<void> {
  await signOut(auth);
}

function stripUndefined<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T;
}

function sanitizeMessageForFirestore(m: ChatMessage): ChatMessage {
  return stripUndefined({
    id: m.id,
    conversation_id: m.conversation_id,
    role: m.role,
    content: (m.content || '').slice(0, 60000),
    thinking: (m.thinking || '').slice(0, 12000),
    metrics: m.metrics || {},
    rating: m.rating || 0,
    created_at: m.created_at || new Date().toISOString(),
    generated_files: (m.generated_files || []).map(gf => ({
      id: gf.id,
      filename: gf.filename,
      format: gf.format,
      size_bytes: gf.size_bytes,
      download_url: gf.download_url,
      preview_url: gf.preview_url || '',
      version: gf.version || 1,
      parent_id: gf.parent_id || '',
      skill_id: gf.skill_id || '',
      rule_profile: gf.rule_profile || '',
      storage: gf.storage || 'server',
      validation: gf.validation || undefined,
      spec:
        gf.spec && JSON.stringify(gf.spec).length <= 32000
          ? gf.spec
          : undefined,
    })),
    documents: (m.documents || []).map(d => ({
      id: d.id,
      conversation_id: d.conversation_id,
      message_id: d.message_id || '',
      filename: d.filename,
      extension: d.extension,
      mime_type: d.mime_type,
      size_bytes: d.size_bytes,
      file_kind: d.file_kind,
      summary_label: d.summary_label,
      metadata: d.metadata || {},
      preview_text: (d.preview_text || '').slice(0, 24000),
      ocr_used: Boolean(d.ocr_used),
      warnings: d.warnings || [],
      total_tokens: d.total_tokens || 0,
      raw_url: d.raw_url || '',
      created_at: d.created_at,
    })),
    tools_used: m.tools_used || [],
    skills_used: m.skills_used || [],
    rule_profile: m.rule_profile || '',
  });
}

function convMetaRef(uid: string, convId: string) {
  return doc(db, 'users', uid, 'conversations', convId);
}

function convBodyRef(uid: string, convId: string) {
  return doc(db, 'users', uid, 'chatBodies', convId);
}

/**
 * Real-time subscription to the user's private conversation list (<5ms from IndexedDB cache).
 */
export function subscribeUserConversations(
  uid: string,
  onUpdate: (items: ConversationSummary[]) => void
): () => void {
  const q = query(collection(db, 'users', uid, 'conversations'), orderBy('updated_at', 'desc'));
  return onSnapshot(
    q,
    snap => {
      const items: ConversationSummary[] = snap.docs.map(d => {
        const data = d.data();
        return {
          id: d.id,
          title: String(data.title || 'New Chat'),
          model: String(data.model || 'qwen3.5:9b-q4_K_M'),
          preset_id: String(data.preset_id || 'general'),
          system_prompt: String(data.system_prompt || ''),
          summary: String(data.summary || ''),
          summarized_until_rowid: Number(data.summarized_until_rowid || 0),
          created_at: String(data.created_at || ''),
          updated_at: String(data.updated_at || ''),
          message_count: Number(data.message_count || 0),
        };
      });
      onUpdate(items);
    },
    err => {
      console.error('Firestore conversations listener error:', err);
    }
  );
}

/**
 * Loads a single conversation's messages & attached file metadata in 1 fast Firestore read (<5ms cached, ~35ms cold).
 */
export async function loadUserConversation(
  uid: string,
  convId: string,
  fallbackSummary?: ConversationSummary
): Promise<ConversationDetail | null> {
  const [bodySnap, metaSnap] = await Promise.all([
    getDoc(convBodyRef(uid, convId)),
    fallbackSummary ? Promise.resolve(null) : getDoc(convMetaRef(uid, convId)),
  ]);

  const meta = fallbackSummary || (metaSnap?.exists() ? (metaSnap.data() as Record<string, unknown>) : null);
  if (!meta && !bodySnap.exists()) return null;

  const body = bodySnap.exists() ? bodySnap.data() : {};
  const nowIso = new Date().toISOString();

  return {
    id: convId,
    title: String((meta as Record<string, unknown>)?.title || body.title || 'New Chat'),
    model: String((meta as Record<string, unknown>)?.model || body.model || 'qwen3.5:9b-q4_K_M'),
    preset_id: String((meta as Record<string, unknown>)?.preset_id || 'general'),
    system_prompt: String((meta as Record<string, unknown>)?.system_prompt || ''),
    summary: String((meta as Record<string, unknown>)?.summary || body.summary || ''),
    summarized_until_rowid: Number((meta as Record<string, unknown>)?.summarized_until_rowid || 0),
    created_at: String((meta as Record<string, unknown>)?.created_at || nowIso),
    updated_at: String((meta as Record<string, unknown>)?.updated_at || nowIso),
    messages: Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : [],
    documents: Array.isArray(body.documents) ? body.documents : [],
  };
}

export async function createUserConversation(uid: string, conv: ConversationDetail): Promise<void> {
  const meta = stripUndefined({
    id: conv.id,
    title: conv.title,
    model: conv.model,
    preset_id: conv.preset_id || 'general',
    system_prompt: conv.system_prompt || '',
    summary: conv.summary || '',
    summarized_until_rowid: conv.summarized_until_rowid || 0,
    created_at: conv.created_at,
    updated_at: conv.updated_at,
    message_count: conv.messages.length,
  });
  const body = stripUndefined({
    title: conv.title,
    model: conv.model,
    summary: conv.summary || '',
    messages: conv.messages.map(sanitizeMessageForFirestore),
    documents: [],
    updated_at: conv.updated_at,
  });
  await Promise.all([setDoc(convMetaRef(uid, conv.id), meta), setDoc(convBodyRef(uid, conv.id), body)]);
}

export async function saveUserConversation(uid: string, conv: ConversationDetail): Promise<void> {
  const cleanMessages = conv.messages.filter(m => !m.streaming).map(sanitizeMessageForFirestore);
  const cleanDocs = (conv.documents || []).map(d =>
    stripUndefined({
      id: d.id,
      conversation_id: d.conversation_id,
      message_id: d.message_id || '',
      filename: d.filename,
      extension: d.extension,
      mime_type: d.mime_type,
      size_bytes: d.size_bytes,
      file_kind: d.file_kind,
      summary_label: d.summary_label,
      metadata: d.metadata || {},
      preview_text: (d.preview_text || '').slice(0, 24000),
      ocr_used: Boolean(d.ocr_used),
      warnings: d.warnings || [],
      total_tokens: d.total_tokens || 0,
      created_at: d.created_at,
    })
  );
  const nowIso = conv.updated_at || new Date().toISOString();
  const meta = stripUndefined({
    id: conv.id,
    title: conv.title,
    model: conv.model,
    preset_id: conv.preset_id || 'general',
    system_prompt: conv.system_prompt || '',
    summary: conv.summary || '',
    summarized_until_rowid: conv.summarized_until_rowid || 0,
    created_at: conv.created_at || nowIso,
    updated_at: nowIso,
    message_count: cleanMessages.length,
  });
  const body = stripUndefined({
    title: conv.title,
    model: conv.model,
    summary: conv.summary || '',
    messages: cleanMessages,
    documents: cleanDocs,
    updated_at: nowIso,
  });
  await Promise.all([
    setDoc(convMetaRef(uid, conv.id), meta, { merge: true }),
    setDoc(convBodyRef(uid, conv.id), body, { merge: true }),
  ]);
}

export async function renameUserConversation(uid: string, convId: string, title: string): Promise<void> {
  const nowIso = new Date().toISOString();
  await Promise.all([
    updateDoc(convMetaRef(uid, convId), { title, updated_at: nowIso }),
    setDoc(convBodyRef(uid, convId), { title, updated_at: nowIso }, { merge: true }),
  ]);
}

export async function deleteUserConversation(uid: string, convId: string): Promise<void> {
  await Promise.all([
    deleteDoc(convMetaRef(uid, convId)).catch(() => {}),
    deleteDoc(convBodyRef(uid, convId)).catch(() => {}),
  ]);
}
