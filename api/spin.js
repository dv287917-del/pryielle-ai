import { randomInt } from "node:crypto";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";

// Spin Wheel: result SERVER par random nikalta hai (crypto randomInt),
// prize yahin lagta hai. Client result fix nahi kar sakta.
// Ek user = ek campaign me ek hi spin (spins/{campaignId}_{uid} doc).

const PRIZES = ["theme", "pro", "pins", "ai", "verified", "luck"];
const LABELS = {
  theme: "New Theme",
  pro: "Pro Plan",
  pins: "Unlimited Pins",
  ai: "Unlimited AI",
  verified: "Verified",
  luck: "Best Luck Next Time",
};
const WEEK = 7 * 24 * 3600 * 1000;

function adminDb() {
  if (!getApps().length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new Error("Vercel Environment Variable FIREBASE_SERVICE_ACCOUNT_JSON missing");
    const svc = JSON.parse(raw);
    initializeApp({ credential: cert(svc), projectId: svc.project_id });
  }
  return getFirestore();
}

async function authUser(req) {
  const h = String(req.headers.authorization || "");
  if (!h.startsWith("Bearer ")) throw Object.assign(new Error("Dobara login karo."), { status: 401 });
  return getAuth().verifyIdToken(h.slice(7));
}

function sections(raw) {
  if (!Array.isArray(raw) || raw.length !== 6) {
    return PRIZES.map((id) => ({ id, label: LABELS[id] }));
  }
  return raw.map((r, i) => {
    const id = r && PRIZES.includes(r.id) ? r.id : PRIZES[i];
    const label = r && typeof r.label === "string" && r.label.trim() ? r.label.trim().slice(0, 28) : LABELS[id];
    return { id, label };
  });
}

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "content-type, authorization");
  res.setHeader("Access-Control-Max-Age", "86400");
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  try {
    const db = adminDb();
    const user = await authUser(req);
    const now = Date.now();

    const cfgSnap = await db.doc("config/app").get();
    const cfg = cfgSnap.exists ? cfgSnap.data() : {};
    const campaignId = String(cfg.spinCampaignId || "");
    if (!cfg.spinOn || !campaignId || now < Number(cfg.spinStartAt || 0) || now > Number(cfg.spinEndAt || 0)) {
      return res.status(409).json({ error: "Spin Wheel event abhi live nahi hai." });
    }
    const secs = sections(cfg.spinSections);
    const spinRef = db.doc(`spins/${campaignId}_${user.uid}`);
    const userRef = db.doc(`users/${user.uid}`);

    const result = await db.runTransaction(async (tx) => {
      const [spinSnap, userSnap] = await Promise.all([tx.get(spinRef), tx.get(userRef)]);
      if (spinSnap.exists) {
        // pehle spin kar chuka hai: wahi result wapas, dusra spin nahi
        return { id: spinSnap.id, ...spinSnap.data(), already: true };
      }
      const u = userSnap.exists ? userSnap.data() : null;
      if (!u || u.banned || (u.approval ?? "approved") !== "approved") {
        throw Object.assign(new Error("Tumhara account approved nahi hai."), { status: 403 });
      }
      const idx = randomInt(0, 6); // fair random, koi fix nahi
      const prize = secs[idx];
      const doc = {
        campaignId,
        uid: user.uid,
        name: String(u.displayName || "Player").slice(0, 40),
        username: String(u.username || "").slice(0, 30),
        prizeId: prize.id,
        prizeLabel: prize.label,
        sectionIndex: idx,
        at: now,
      };
      tx.set(spinRef, doc);
      // prize asal me lagao
      if (prize.id === "pro") {
        tx.update(userRef, { proUntil: Math.max(now, Number(u.proUntil || 0)) + WEEK });
      } else if (prize.id === "verified") {
        tx.update(userRef, { verifiedUntil: Math.max(now, Number(u.verifiedUntil || 0)) + WEEK });
      } else if (prize.id === "pins") {
        tx.update(userRef, { unlimitedPins: true });
      } else if (prize.id === "ai") {
        tx.update(userRef, { unlimitedAi: true });
      } else if (prize.id === "theme") {
        tx.update(userRef, { unlockedThemes: FieldValue.arrayUnion("spinroyal") });
      }
      return { id: spinRef.id, ...doc };
    });

    return res.status(200).json({ result });
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message || "Spin nahi ho paya." });
  }
}
