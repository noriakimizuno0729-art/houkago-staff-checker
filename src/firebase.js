// Firebase設定ファイル

import { initializeApp } from 'firebase/app';
import { getFirestore } from 'firebase/firestore';

// Firebase設定
const firebaseConfig = {
  apiKey: "AIzaSyAOvumX3OwUGljyvPq54fx-HduedskMRaI",
  authDomain: "houkago-staff-checker.firebaseapp.com",
  projectId: "houkago-staff-checker",
  storageBucket: "houkago-staff-checker.firebasestorage.app",
  messagingSenderId: "1025457821131",
  appId: "1:1025457821131:web:f750decd03ed9a4ea2924e"
};

// Firebase初期化
const app = initializeApp(firebaseConfig);

// Firestore初期化
export const db = getFirestore(app);

export default app;
