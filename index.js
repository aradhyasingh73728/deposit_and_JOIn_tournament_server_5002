/* ============================= IMPORTS ============================= */
import express from "express";
import cors from "cors";
import compression from "compression";
import { nanoid } from "nanoid";
import { createClient } from "@supabase/supabase-js";
import { format } from "date-fns-tz";
import { createRequireUser, createRequireAdmin } from "./authMiddleware.js";
import dotenv from "dotenv";
dotenv.config();

import crypto from "crypto";

console.log("DEPOSIT JWT CHECK:", {
  length: process.env.JWT_SECRET?.length,
  fingerprint: crypto
    .createHash("sha256")
    .update(process.env.JWT_SECRET || "")
    .digest("hex")
    .slice(0, 10),
});


/* ============================= APP ============================= */
const app = express();

/* ============================= ENV CHECK ============================= */
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
}

/* ============================= SUPABASE ============================= */
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  }
);

/* ============================= AUTH MIDDLEWARE ============================= */
const requireUser = createRequireUser(supabase);
const requireAdmin = createRequireAdmin(supabase);

/* ============================= MIDDLEWARE ============================= */
app.use(cors({
  origin: true,
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
}));

// JSON responses chhote bhejne ke liye (fast loading)
app.use(compression());

app.use(express.json());

// 500ms se slow requests terminal me dikhenge (slow route pakadne ke liye)
app.use((req, res, next) => {
  const start = Date.now();

  res.on("finish", () => {
    const ms = Date.now() - start;

    if (ms > 500) {
      console.log(
        `SLOW REQUEST: ${req.method} ${req.originalUrl.split("?")[0]} ${ms}ms`
      );
    }
  });

  next();
});

/* ============================= CACHE AND LOCKS ============================= */
const tournamentRooms = {};
const tournamentJoinLocks = new Map();

const ALLOWED_DEPOSIT_AMOUNTS = [
  50, 100, 200, 300, 400, 500, 1000, 5000,
];

const depositRequestTracker = new Map();
const DEPOSIT_RATE_LIMIT = 5;
const DEPOSIT_RATE_WINDOW_MS = 10 * 60 * 1000;

/* ============================= BASIC HELPERS ============================= */
const cleanString = (value) => String(value ?? "").trim();

const normalizeTime = (value) => {
  const time = cleanString(value);

  if (!time) return "";

  // HH:MM -> HH:MM:SS
  if (/^\d{2}:\d{2}$/.test(time)) return `${time}:00`;

  // HH:MM:SS
  if (/^\d{2}:\d{2}:\d{2}$/.test(time)) return time;

  // ISO timestamp or other parseable time
  const parsed = new Date(`1970-01-01T${time}`);

  if (!Number.isNaN(parsed.getTime())) {
    return `${String(parsed.getUTCHours()).padStart(2, "0")}:${String(
      parsed.getUTCMinutes()
    ).padStart(2, "0")}:${String(parsed.getUTCSeconds()).padStart(2, "0")}`;
  }

  return time;
};

const createMatchKey = (tournamentId, date, time) => {
  const id = cleanString(tournamentId);
  const matchDate = cleanString(date);
  const matchTime = normalizeTime(time);

  if (!id || !matchDate || !matchTime) return "";

  return `${id}|${matchDate}|${matchTime}`;
};

const getMatchDetails = (source = {}) => {
  const tournamentId = cleanString(source.tournamentId);
  const date = cleanString(source.date);
  const time = normalizeTime(source.time);

  return {
    tournamentId,
    date,
    time,
    matchKey: createMatchKey(tournamentId, date, time),
  };
};

const runWithTournamentJoinLock = async (matchKey, task) => {
  const previous = tournamentJoinLocks.get(matchKey) || Promise.resolve();

  let releaseCurrent;
  const current = new Promise((resolve) => {
    releaseCurrent = resolve;
  });

  const queue = previous.then(() => current);
  tournamentJoinLocks.set(matchKey, queue);

  try {
    await previous;
    return await task();
  } finally {
    releaseCurrent();

    if (tournamentJoinLocks.get(matchKey) === queue) {
      tournamentJoinLocks.delete(matchKey);
    }
  }
};

/* ============================= DATABASE TOURNAMENT CONFIG ============================= */

const TOURNAMENT_COLUMNS = [
  "tournament_id",
  "tournament_name",
  "game_mode",
  "match_type",
  "map",
  "date",
  "time",
  "entry_fee",
  "prize_pool",
  "per_kill",
  "slots",
  "rules",
  "image_url",
  "status",
  "published",
  "tournament_status",
].join(",");

// Row ko validate karke config banata hai (single aur batch dono use karte hain)
const buildTournamentConfig = (data) => {
  if (!data) {
    return { success: false, message: "Tournament not found" };
  }

  if (data.published !== true) {
    return { success: false, message: "Tournament is not published" };
  }

  const status = cleanString(data.tournament_status).toLowerCase();

  if (status === "cancelled" || status === "completed") {
    return { success: false, message: "This tournament is not available" };
  }

  const entryFee = Number(data.entry_fee);
  const slots = Number(data.slots);
  const prizePool = Number(data.prize_pool ?? 0);
  const perKill = Number(data.per_kill ?? 0);

  if (!Number.isFinite(entryFee) || entryFee < 0) {
    return { success: false, message: "Invalid tournament entry fee" };
  }

  if (!Number.isInteger(slots) || slots < 1) {
    return { success: false, message: "Invalid tournament slots" };
  }

  if (!Number.isFinite(prizePool) || prizePool < 0) {
    return { success: false, message: "Invalid prize pool" };
  }

  if (!Number.isFinite(perKill) || perKill < 0) {
    return { success: false, message: "Invalid per-kill amount" };
  }

  if (!data.date || !data.time) {
    return { success: false, message: "Tournament date and time are required" };
  }

  return {
    success: true,
    tournament: {
      ...data,
      entry_fee: entryFee,
      slots,
      prize_pool: prizePool,
      per_kill: perKill,
      time: normalizeTime(data.time),
      date: String(data.date),
    },
  };
};

/*
  Tournament config ka chhota cache (5 sec).
  Cards/slots check baar baar DB nahi jayenge.
  Join karte time hamesha fresh data use hota hai (paisa safe).
*/
const tournamentConfigCache = new Map();
const CONFIG_CACHE_MS = 5000;
const CONFIG_CACHE_MAX = 500;

const readConfigCache = (id) => {
  const hit = tournamentConfigCache.get(id);

  if (hit && hit.expiresAt > Date.now()) return hit.result;

  if (hit) tournamentConfigCache.delete(id);

  return null;
};

const writeConfigCache = (id, result) => {
  // Sirf valid config cache hoga (publish hote hi dikhna chahiye)
  if (!result.success) return;

  if (tournamentConfigCache.size >= CONFIG_CACHE_MAX) {
    tournamentConfigCache.clear();
  }

  tournamentConfigCache.set(id, {
    result,
    expiresAt: Date.now() + CONFIG_CACHE_MS,
  });
};

const getTournamentConfig = async (tournamentId, { fresh = false } = {}) => {
  const id = cleanString(tournamentId);

  if (!id) {
    return { success: false, message: "Tournament ID required" };
  }

  if (!fresh) {
    const cached = readConfigCache(id);

    if (cached) return cached;
  }

  const { data, error } = await supabase
    .from("create_tournament")
    .select(TOURNAMENT_COLUMNS)
    .eq("tournament_id", id)
    .maybeSingle();

  if (error) {
    console.error("TOURNAMENT CONFIG ERROR:", error);
    return { success: false, message: "Could not load tournament configuration" };
  }

  const result = buildTournamentConfig(data);

  writeConfigCache(id, result);

  return result;
};

// Kai tournaments ka config ek hi query me
const getTournamentConfigs = async (ids) => {
  const results = new Map();
  const missing = [];

  for (const id of ids) {
    const cached = readConfigCache(id);

    if (cached) {
      results.set(id, cached);
    } else {
      missing.push(id);
    }
  }

  if (missing.length > 0) {
    const { data, error } = await supabase
      .from("create_tournament")
      .select(TOURNAMENT_COLUMNS)
      .in("tournament_id", missing);

    if (error) {
      console.error("TOURNAMENT CONFIGS ERROR:", error);

      for (const id of missing) {
        results.set(id, {
          success: false,
          message: "Could not load tournament configuration",
        });
      }

      return results;
    }

    const rowsById = new Map(
      (data || []).map((row) => [cleanString(row.tournament_id), row])
    );

    for (const id of missing) {
      const result = buildTournamentConfig(rowsById.get(id));

      writeConfigCache(id, result);
      results.set(id, result);
    }
  }

  return results;
};

/* ============================= MATCH COUNTS (BATCH) ============================= */
let countRpcWarned = false;

const getMatchCounts = async (matchKeys) => {
  const counts = new Map();

  if (matchKeys.length === 0) return counts;

  // Best: ek SQL function se saare counts ek query me
  const { data, error } = await supabase.rpc("tournament_match_counts", {
    p_keys: matchKeys,
  });

  if (!error && Array.isArray(data)) {
    data.forEach((row) => {
      counts.set(cleanString(row.match_key), Number(row.total) || 0);
    });

    return counts;
  }

  if (error && !countRpcWarned) {
    countRpcWarned = true;

    console.warn(
      "tournament_match_counts RPC not found, using slower fallback:",
      error.message
    );
  }

  // Fallback: parallel count queries
  await Promise.all(
    matchKeys.map(async (key) => {
      const { count, error: countError } = await supabase
        .from("tournament_joins")
        .select("*", { count: "exact", head: true })
        .eq("match_key", key);

      if (countError) throw new Error(countError.message);

      counts.set(key, count || 0);
    })
  );

  return counts;
};

const getJoinedMatchKeys = async (profileId, matchKeys) => {
  const joined = new Set();

  if (!profileId || matchKeys.length === 0) return joined;

  const { data, error } = await supabase
    .from("tournament_joins")
    .select("match_key")
    .eq("profile_id", profileId)
    .in("match_key", matchKeys);

  if (error) throw new Error(error.message);

  (data || []).forEach((row) => joined.add(cleanString(row.match_key)));

  return joined;
};

/* ============================= DEPOSIT RATE LIMIT ============================= */
const checkDepositRateLimit = (profileId) => {
  const now = Date.now();
  const existing = depositRequestTracker.get(profileId);

  if (!existing || now - existing.firstRequest > DEPOSIT_RATE_WINDOW_MS) {
    depositRequestTracker.set(profileId, {
      count: 1,
      firstRequest: now,
    });
    return { allowed: true };
  }

  if (existing.count >= DEPOSIT_RATE_LIMIT) {
    return { allowed: false };
  }

  existing.count += 1;
  return { allowed: true };
};

/* ============================= UNIQUE DEPOSIT ID ============================= */
const generateUniqueDepositId = async () => {
  for (let attempt = 0; attempt < 10; attempt++) {
    const depositId = nanoid(6);

    const { data, error } = await supabase
      .from("DepositUser")
      .select("id")
      .eq("deposit_id", depositId)
      .maybeSingle();

    if (error) {
      console.error("DEPOSIT ID CHECK ERROR:", error);
      throw new Error("Could not generate Deposit ID");
    }

    if (!data) return depositId;
  }

  throw new Error("Could not generate unique Deposit ID");
};

/* ============================= RESOLVE PROFILE FROM BGMI ============================= */
const resolveProfileFromBgmi = async (bgmiId) => {
  const cleanBgmiId = cleanString(bgmiId);

  if (!cleanBgmiId) {
    return { profileId: "", error: "bgmiId required" };
  }

  const { data, error } = await supabase
    .from("tournament_joins")
    .select("profile_id")
    .eq("bgmi_id", cleanBgmiId);

  if (error) {
    console.error("PROFILE RESOLVE ERROR:", error);
    return { profileId: "", error: error.message };
  }

  const uniqueProfiles = [
    ...new Set((data || [])
      .map((row) => cleanString(row.profile_id))
      .filter(Boolean)),
  ];

  if (uniqueProfiles.length === 1) {
    return { profileId: uniqueProfiles[0], error: "" };
  }

  if (uniqueProfiles.length > 1) {
    return {
      profileId: "",
      error: "This BGMI ID is used by multiple accounts. profileId is required.",
    };
  }

  return {
    profileId: "",
    error: "Profile could not be identified. profileId is required.",
  };
};

/* ============================= GET USER BALANCE ============================= */
const getUserBalance = async (profileId) => {
  const id = cleanString(profileId);

  if (!id) {
    return { success: false, message: "profileId required", balance: null };
  }

  const { data, error } = await supabase
    .from("registeruser")
    .select("profile_id, balance")
    .eq("profile_id", id)
    .single();

  if (error || !data) {
    return { success: false, message: "User account not found", balance: null };
  }

  const balance = Number(data.balance || 0);

  if (!Number.isFinite(balance)) {
    return { success: false, message: "Invalid wallet balance", balance: null };
  }

  return { success: true, balance, profileId: data.profile_id };
};

/* ============================= GET USER ACCOUNT ============================= */
const getUserAccount = async (profileId) => {
  const id = cleanString(profileId);

  if (!id) return { success: false, message: "profileId required" };

  const { data, error } = await supabase
    .from("registeruser")
    .select("profile_id, username, email, verified")
    .eq("profile_id", id)
    .single();

  if (error || !data) {
    return { success: false, message: "User account not found" };
  }

  return { success: true, user: data };
};

/* ============================= GET USER + BALANCE (JOIN ke liye, ek query) ============================= */
const getUserForJoin = async (profileId) => {
  const id = cleanString(profileId);

  if (!id) return { success: false, message: "profileId required" };

  const { data, error } = await supabase
    .from("registeruser")
    .select("profile_id, username, email, verified, balance")
    .eq("profile_id", id)
    .single();

  if (error || !data) {
    return { success: false, message: "User account not found" };
  }

  const balance = Number(data.balance || 0);

  if (!Number.isFinite(balance)) {
    return { success: false, message: "Invalid wallet balance" };
  }

  return {
    success: true,
    user: {
      profile_id: data.profile_id,
      username: data.username,
      email: data.email,
      verified: data.verified,
    },
    balance,
  };
};

/* ============================= DEDUCT ENTRY FEE ============================= */
const deductTournamentEntryFee = async (
  profileId,
  amount,
  knownBalance = null
) => {
  const entryFee = Number(amount);

  if (!Number.isFinite(entryFee) || entryFee < 0) {
    return { success: false, message: "Invalid entry fee" };
  }

  let currentBalance;

  if (Number.isFinite(knownBalance)) {
    // Balance abhi-abhi padha ja chuka hai (extra query nahi).
    // Neeche .eq("balance", currentBalance) se race condition safe rehti hai.
    currentBalance = knownBalance;
  } else {
    const balanceResult = await getUserBalance(profileId);
    if (!balanceResult.success) return balanceResult;

    currentBalance = balanceResult.balance;
  }

  if (currentBalance < entryFee) {
    return {
      success: false,
      message: `Insufficient balance. Required ₹${entryFee}, available ₹${currentBalance}.`,
      currentBalance,
      requiredAmount: entryFee,
    };
  }

  if (entryFee === 0) {
    return {
      success: true,
      deducted: 0,
      previousBalance: currentBalance,
      newBalance: currentBalance,
    };
  }

  const newBalance = currentBalance - entryFee;

  const { data, error } = await supabase
    .from("registeruser")
    .update({ balance: newBalance })
    .eq("profile_id", profileId)
    .eq("balance", currentBalance)
    .select("profile_id, balance")
    .maybeSingle();

  if (error || !data) {
    console.error("WALLET DEDUCTION ERROR:", error);
    return {
      success: false,
      message: "Wallet changed during transaction. Please try again.",
    };
  }

  return {
    success: true,
    deducted: entryFee,
    previousBalance: currentBalance,
    newBalance,
  };
};

/* ============================= REFUND ENTRY FEE ============================= */
const refundTournamentEntryFee = async (profileId, amount) => {
  const refundAmount = Number(amount);

  if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
    return { success: true, refunded: 0 };
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const balanceResult = await getUserBalance(profileId);

    if (!balanceResult.success) {
      return {
        success: false,
        refunded: 0,
        message: "Could not fetch balance for refund",
      };
    }

    const currentBalance = balanceResult.balance;
    const newBalance = currentBalance + refundAmount;

    const { data, error } = await supabase
      .from("registeruser")
      .update({ balance: newBalance })
      .eq("profile_id", profileId)
      .eq("balance", currentBalance)
      .select("profile_id, balance")
      .maybeSingle();

    if (error) {
      return { success: false, refunded: 0, message: error.message };
    }

    if (data) {
      return {
        success: true,
        refunded: refundAmount,
        previousBalance: currentBalance,
        newBalance,
      };
    }
  }

  return {
    success: false,
    refunded: 0,
    message: "Wallet refund could not be completed automatically",
  };
};

/* ============================= HEALTH ============================= */
app.get("/health", (req, res) => {
  res.json({
    status: "OK",
    time: new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
    supabase: "Configured",
    tournamentConfig: "DATABASE DYNAMIC",
    matchWiseDuplicateProtection: "ACTIVE",
    walletDeduction: "ACTIVE",
    rollback: "ACTIVE",
    deposits: "ACTIVE",
  });
});

/* ============================= MY BALANCE ============================= */
app.get("/api/my-balance", async (req, res) => {
  try {
    const profileId = cleanString(req.query.profileId);

    if (!profileId) return res.json({ balance: 0 });

    const result = await getUserBalance(profileId);

    return res.json({
      balance: result.success ? result.balance : 0,
    });
  } catch (err) {
    console.error("BALANCE ERROR:", err);
    return res.json({ balance: 0 });
  }
});

/* ============================= CLEAR APPROVED DEPOSITS ============================= */
app.delete("/api/admin/clear-approved/:profileId", requireAdmin, async (req, res) => {
  try {
    const profileId = cleanString(req.params.profileId);

    if (!profileId) {
      return res.status(400).json({
        success: false,
        message: "profileId required",
      });
    }

    const { data, error } = await supabase
      .from("DepositUser")
      .delete()
      .eq("profile_id", profileId)
      .eq("status", "approved")
      .select("amount, date_ist");

    if (error) {
      return res.status(500).json({ success: false, message: error.message });
    }

    return res.json({
      success: true,
      cleared: data?.length || 0,
      message: "Approved history cleared. Wallet unchanged.",
    });
  } catch (err) {
    console.error("CLEAR APPROVED ERROR:", err);
    return res.status(500).json({ success: false, message: "Clear failed" });
  }
});

/* ============================= ROLLBACK JOIN ============================= */
app.post("/api/rollback-join/:tournamentId", async (req, res) => {
  try {
    const tournamentId = cleanString(req.params.tournamentId);
    const profileId = cleanString(req.query.profileId);
    const bgmiId = cleanString(req.query.bgmiId);
    const { date, time, matchKey } = getMatchDetails({
      tournamentId,
      date: req.query.date,
      time: req.query.time,
    });

    if (!matchKey) {
      return res.status(400).json({
        success: false,
        message: "tournamentId, date and time required",
      });
    }

    if (profileId) {
      const { data, error } = await supabase
        .from("tournament_joins")
        .delete()
        .eq("match_key", matchKey)
        .eq("profile_id", profileId)
        .select("id");

      if (error) {
        return res.status(500).json({ success: false, message: error.message });
      }

      return res.json({
        success: true,
        deleted: data?.length || 0,
        matchKey,
      });
    }

    if (!bgmiId) {
      return res.status(400).json({
        success: false,
        message: "profileId or bgmiId required",
      });
    }

    const { data: rows, error } = await supabase
      .from("tournament_joins")
      .select("id")
      .eq("match_key", matchKey)
      .eq("bgmi_id", bgmiId);

    if (error) {
      return res.status(500).json({ success: false, message: error.message });
    }

    if (!rows?.length) {
      return res.json({ success: true, deleted: 0 });
    }

    if (rows.length > 1) {
      return res.status(409).json({
        success: false,
        message: "Multiple accounts use this BGMI ID. profileId required.",
      });
    }

    const { error: deleteError } = await supabase
      .from("tournament_joins")
      .delete()
      .eq("id", rows[0].id)
      .eq("match_key", matchKey);

    if (deleteError) {
      return res.status(500).json({
        success: false,
        message: deleteError.message,
      });
    }

    return res.json({ success: true, deleted: 1, matchKey });
  } catch (err) {
    console.error("ROLLBACK ERROR:", err);
    return res.status(500).json({ success: false, message: "Rollback failed" });
  }
});

/* ============================= JOIN TOURNAMENT - DYNAMIC ============================= */
app.post("/api/join-tournament", async (req, res) => {
  const data = req.body || {};

  const tournamentId = cleanString(data.tournamentId);
  const bgmiId = cleanString(data.bgmiId);
  const playerName = cleanString(data.playerName);
  const profileId = cleanString(data.profileId);
  const profileName = cleanString(data.profileName);
  const requestedDate = cleanString(data.date);
  const requestedTime = normalizeTime(data.time);

  if (!tournamentId || !bgmiId || !playerName || !profileId) {
    return res.status(400).json({
      success: false,
      message: "tournamentId, bgmiId, playerName and profileId are required",
    });
  }

  try {
    // Join me hamesha FRESH config (cache nahi), taaki fee/slots galat na ho
    const configResult = await getTournamentConfig(tournamentId, {
      fresh: true,
    });

    if (!configResult.success) {
      return res.status(400).json({
        success: false,
        message: configResult.message,
      });
    }

    const tournament = configResult.tournament;

    if (
      requestedDate !== tournament.date ||
      requestedTime !== tournament.time
    ) {
      return res.status(409).json({
        success: false,
        message: "Tournament date or time has changed. Refresh and try again.",
        date: tournament.date,
        time: tournament.time,
      });
    }

    const matchKey = createMatchKey(
      tournamentId,
      tournament.date,
      tournament.time
    );

    return await runWithTournamentJoinLock(matchKey, async () => {
      // 3 reads ek saath (pehle ek ke baad ek hote the)
      const [account, existingResult, countResult] = await Promise.all([
        getUserForJoin(profileId),

        supabase
          .from("tournament_joins")
          .select("id")
          .eq("match_key", matchKey)
          .eq("profile_id", profileId)
          .maybeSingle(),

        supabase
          .from("tournament_joins")
          .select("*", { count: "exact", head: true })
          .eq("match_key", matchKey),
      ]);

      if (!account.success) {
        return res.status(404).json({
          success: false,
          message: account.message,
        });
      }

      const dbUser = account.user;

      if (dbUser.verified === false) {
        return res.status(403).json({
          success: false,
          message: "Please verify your account first",
        });
      }

      const { data: existingJoin, error: existingError } = existingResult;

      if (existingError) {
        return res.status(500).json({
          success: false,
          message: existingError.message,
        });
      }

      if (existingJoin) {
        return res.json({
          success: false,
          alreadyJoined: true,
          message: "Already joined this match!",
        });
      }

      const { count, error: countError } = countResult;

      if (countError) {
        return res.status(500).json({
          success: false,
          message: countError.message,
        });
      }

      if ((count || 0) >= tournament.slots) {
        return res.status(409).json({
          success: false,
          message: `Tournament Full (${count || 0}/${tournament.slots} slots)`,
        });
      }

      const balanceBefore = account.balance;

      const deduction = await deductTournamentEntryFee(
        profileId,
        tournament.entry_fee,
        balanceBefore
      );

      if (!deduction.success) {
        return res.status(400).json({
          success: false,
          insufficientBalance: String(deduction.message || "")
            .toLowerCase()
            .includes("insufficient"),
          message: deduction.message,
          balance: deduction.currentBalance ?? balanceBefore,
        });
      }

      const cleanData = {
        tournament_id: tournament.tournament_id,
        match_key: matchKey,
        tournament_name: tournament.tournament_name,
        player_name: playerName,
        bgmi_id: bgmiId,
        profile_name: cleanString(dbUser.username) || profileName || playerName,
        profile_id: profileId,
        mode: cleanString(tournament.game_mode) || "TDM",
        rules: cleanString(tournament.rules),
        date: tournament.date,
        time: tournament.time,
        map: cleanString(tournament.map) || "Erangel",
        entry_fee: tournament.entry_fee,
        prize_pool: tournament.prize_pool,
        slots: tournament.slots,
        status: "Registered",
        joined_at: new Date().toISOString(),
        room_id: "",
        room_password: "",
      };

      const { data: newJoin, error } = await supabase
        .from("tournament_joins")
        .insert([cleanData])
        .select()
        .single();

      if (error) {
        console.error("JOIN INSERT ERROR:", error);

        const refund = await refundTournamentEntryFee(
          profileId,
          tournament.entry_fee
        );

        if (!refund.success) {
          console.error("CRITICAL JOIN + REFUND FAILURE:", {
            profileId,
            matchKey,
            entryFee: tournament.entry_fee,
            refundError: refund.message,
          });
        }

        if (error.code === "23505") {
          return res.status(409).json({
            success: false,
            alreadyJoined: true,
            refunded: refund.success,
            message: "Already joined this match!",
          });
        }

        return res.status(500).json({
          success: false,
          message: "Tournament join could not be completed",
          refunded: refund.success,
        });
      }

      return res.json({
        success: true,
        alreadyJoined: false,
        joinId: newJoin.id,
        matchKey,
        entryFee: tournament.entry_fee,
        slots: tournament.slots,
        previousBalance: deduction.previousBalance,
        newBalance: deduction.newBalance,
        message: "Successfully joined tournament match!",
      });
    });
  } catch (err) {
    console.error("JOIN SERVER ERROR:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
});

/* ============================= CHECK JOIN ============================= */
app.get("/api/check-join/:tournamentId", async (req, res) => {
  try {
    const tournamentId = cleanString(req.params.tournamentId);
    const profileId = cleanString(req.query.profileId);
    const bgmiId = cleanString(req.query.bgmiId);

    const { matchKey } = getMatchDetails({
      tournamentId,
      date: req.query.date,
      time: req.query.time,
    });

    if (!matchKey) {
      return res.status(400).json({
        joined: false,
        message: "tournamentId, date and time are required",
      });
    }

    let targetProfileId = profileId;

    if (!targetProfileId && bgmiId) {
      const resolved = await resolveProfileFromBgmi(bgmiId);

      if (!resolved.profileId) {
        return res.status(409).json({
          joined: false,
          message: resolved.error,
        });
      }

      targetProfileId = resolved.profileId;
    }

    if (!targetProfileId) {
      return res.status(400).json({
        joined: false,
        message: "profileId required",
      });
    }

    const { data, error } = await supabase
      .from("tournament_joins")
      .select("id")
      .eq("match_key", matchKey)
      .eq("profile_id", targetProfileId)
      .maybeSingle();

    if (error) {
      return res.status(500).json({ joined: false, message: error.message });
    }

    return res.json({ joined: !!data, matchKey });
  } catch (err) {
    console.error("CHECK JOIN ERROR:", err);
    return res.status(500).json({ joined: false });
  }
});

/* ============================= SLOT COUNT - DYNAMIC ============================= */
app.get("/api/tournament-slots-count/:tournamentId", async (req, res) => {
  try {
    const tournamentId = cleanString(req.params.tournamentId);

    // Cached config (5 sec) => ab har request par create_tournament query nahi
    const configResult = await getTournamentConfig(tournamentId);

   if (!configResult.success) {
  const isDeleted =
    configResult.message === "Tournament not found";

  return res.status(200).json({
    success: false,
    deleted: isDeleted,
    message: configResult.message,
    registered: 0,
    max: 0,
  });
}

    const tournament = configResult.tournament;

    const { matchKey } = getMatchDetails({
      tournamentId,
      date: req.query.date,
      time: req.query.time,
    });

    const expectedKey = createMatchKey(
      tournamentId,
      tournament.date,
      tournament.time
    );

    if (!matchKey || matchKey !== expectedKey) {
      return res.status(409).json({
        success: false,
        message: "Tournament date or time mismatch",
        registered: 0,
        max: tournament.slots,
      });
    }

    const { count, error } = await supabase
      .from("tournament_joins")
      .select("*", { count: "exact", head: true })
      .eq("match_key", matchKey);

    if (error) {
      return res.status(500).json({
        success: false,
        message: error.message,
        registered: 0,
        max: tournament.slots,
      });
    }

    return res.json({
      success: true,
      matchKey,
      registered: count || 0,
      max: tournament.slots,
      remaining: Math.max(0, tournament.slots - (count || 0)),
    });
  } catch (err) {
    console.error("SLOTS ERROR:", err);
    return res.status(500).json({
      success: false,
      registered: 0,
      max: 0,
    });
  }
});

/* ============================= TOURNAMENTS STATUS (BATCH) =============================
  NEW: Home ke saare cards ka slots + joined status ek hi request me.
  Pehle: har card ke liye 2 requests (slots-count + check-join).
  Ab: poore Home ke liye sirf 1 request.

  POST /api/tournaments-status
  body: {
    profileId: "BGMI-8523",           // optional (guest ho to khali)
    tournaments: [
      { tournamentId: "ABC123", date: "2026-11-30", time: "18:00" }
    ]
  }
*/
app.post("/api/tournaments-status", async (req, res) => {
  try {
    const profileId = cleanString(req.body?.profileId);

    const rawItems = Array.isArray(req.body?.tournaments)
      ? req.body.tournaments.slice(0, 50)
      : [];

    const wanted = rawItems
      .map((item) => {
        const tournamentId = cleanString(item?.tournamentId);
        const requestDate = cleanString(item?.date);
        const requestTime = cleanString(item?.time);

        return {
          tournamentId,
          requestDate,
          requestTime,
          matchKey: createMatchKey(tournamentId, requestDate, requestTime),
        };
      })
      .filter((item) => item.tournamentId && item.matchKey);

    if (wanted.length === 0) {
      return res.json({ success: true, statuses: [] });
    }

    const ids = [...new Set(wanted.map((item) => item.tournamentId))];

    // 1 query: saare tournaments ka config
    const configs = await getTournamentConfigs(ids);

    // Sirf sahi date/time wale tournaments ke match keys
    const validKeys = [
      ...new Set(
        wanted
          .filter((item) => {
            const config = configs.get(item.tournamentId);

            if (!config?.success) return false;

            const expectedKey = createMatchKey(
              item.tournamentId,
              config.tournament.date,
              config.tournament.time
            );

            return item.matchKey === expectedKey;
          })
          .map((item) => item.matchKey)
      ),
    ];

    // 2 queries ek saath: slots count + user joined
    const [counts, joinedKeys] = await Promise.all([
      getMatchCounts(validKeys),
      getJoinedMatchKeys(profileId, validKeys),
    ]);

    const statuses = wanted.map((item) => {
      const config = configs.get(item.tournamentId);

      const base = {
        tournamentId: item.tournamentId,
        date: item.requestDate,
        time: item.requestTime,
      };

      if (!config?.success) {
        return {
          ...base,
          ok: false,
          message: config?.message || "Tournament unavailable",
          registered: 0,
          max: 0,
          joined: false,
        };
      }

      const tournament = config.tournament;

      const expectedKey = createMatchKey(
        item.tournamentId,
        tournament.date,
        tournament.time
      );

      if (item.matchKey !== expectedKey) {
        return {
          ...base,
          ok: false,
          message: "Tournament date or time mismatch",
          registered: 0,
          max: tournament.slots,
          joined: false,
        };
      }

      const registered = counts.get(item.matchKey) || 0;

      return {
        ...base,
        ok: true,
        matchKey: item.matchKey,
        registered,
        max: tournament.slots,
        remaining: Math.max(0, tournament.slots - registered),
        joined: joinedKeys.has(item.matchKey),
      };
    });

    res.set("Cache-Control", "no-store");

    return res.json({ success: true, statuses });
  } catch (err) {
    console.error("TOURNAMENTS STATUS ERROR:", err);

    return res.status(500).json({
      success: false,
      message: "Could not load tournament status",
      statuses: [],
    });
  }
});

/* ============================= MY MATCHES ============================= */
app.get("/api/my-matches", async (req, res) => {
  try {
    let profileId = cleanString(req.query.profileId);
    const bgmiId = cleanString(req.query.bgmiId);

    if (!profileId && bgmiId) {
      const resolved = await resolveProfileFromBgmi(bgmiId);

      if (!resolved.profileId) {
        return res.status(409).json({
          success: false,
          message: resolved.error,
          matches: [],
        });
      }

      profileId = resolved.profileId;
    }

    if (!profileId) {
      return res.status(400).json({
        success: false,
        message: "profileId required",
        matches: [],
      });
    }

    // STEP 1: Fetch player's joined tournaments
    const { data, error } = await supabase
      .from("tournament_joins")
      .select("*")
      .eq("profile_id", profileId)
      .order("joined_at", { ascending: false });

    if (error) {
      console.error("MY MATCHES FETCH ERROR:", error);

      return res.status(500).json({
        success: false,
        message: error.message,
        matches: [],
      });
    }

    const joinedMatches = data || [];

    // No joined tournaments
    if (joinedMatches.length === 0) {
      return res.json({
        success: true,
        profileId,
        matches: [],
      });
    }

    // STEP 2: Get unique tournament IDs
    const tournamentIds = [
      ...new Set(
        joinedMatches
          .map((match) => cleanString(match.tournament_id))
          .filter(Boolean)
      ),
    ];

    // STEP 3: Fetch current tournament statuses
    const { data: tournamentData, error: statusError } =
      await supabase
        .from("create_tournament")
        .select("tournament_id, status, tournament_status")
        .in("tournament_id", tournamentIds);

    if (statusError) {
      console.error("MY MATCHES STATUS ERROR:", statusError);

      return res.status(500).json({
        success: false,
        message: "Could not verify tournament statuses.",
        matches: [],
      });
    }

    // STEP 4: Identify completed tournaments
    const completedTournamentIds = new Set(
      (tournamentData || [])
        .filter((tournament) => {
          const status = cleanString(
            tournament.status
          ).toLowerCase();

          const tournamentStatus = cleanString(
            tournament.tournament_status
          ).toLowerCase();

          return (
            status === "completed" ||
            tournamentStatus === "completed"
          );
        })
        .map((tournament) =>
          cleanString(tournament.tournament_id)
        )
    );

    // STEP 5: Remove completed tournaments from My Matches
    const activeMatches = joinedMatches.filter(
      (match) =>
        !completedTournamentIds.has(
          cleanString(match.tournament_id)
        )
    );

    // STEP 6: Add room details
    const matches = activeMatches.map((match) => {
      const cachedRoom =
        tournamentRooms[match.match_key] || {};

      return {
        ...match,
        roomId:
          match.room_id ||
          cachedRoom.roomId ||
          "",
        roomPassword:
          match.room_password ||
          cachedRoom.roomPassword ||
          "",
      };
    });

    return res.json({
      success: true,
      profileId,
      matches,
      totalMatches: matches.length,
      hiddenCompleted: completedTournamentIds.size,
    });

  } catch (err) {
    console.error("MY MATCHES ERROR:", err);

    return res.status(500).json({
      success: false,
      message: "Could not load My Matches.",
      matches: [],
    });
  }
});


/* ============================= ADMIN JOINS ============================= */
app.get("/api/admin/joins", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("tournament_joins")
      .select("*")
      .order("joined_at", { ascending: false });

    if (error) {
      return res.status(500).json({
        tournamentJoins: [],
        message: error.message,
      });
    }

    const synced = (data || []).map((join) => {
      const cachedRoom = tournamentRooms[join.match_key] || {};

      return {
        ...join,
        room_id: join.room_id || cachedRoom.roomId || "",
        room_password: join.room_password || cachedRoom.roomPassword || "",
      };
    });

    return res.json({ tournamentJoins: synced });
  } catch (err) {
    console.error("ADMIN JOINS ERROR:", err);
    return res.status(500).json({ tournamentJoins: [] });
  }
});

/* ============================= SAVE ROOM ============================= */
app.put("/api/admin/set-room-by-tournament", async (req, res) => {
  const tournamentId = cleanString(req.body?.tournamentId);
  const date = cleanString(req.body?.date);
  const time = normalizeTime(req.body?.time);
  const roomId = cleanString(req.body?.roomId);
  const roomPassword = cleanString(req.body?.roomPassword);

  const matchKey = createMatchKey(tournamentId, date, time);

  if (!matchKey) {
    return res.status(400).json({
      success: false,
      message: "tournamentId, date and time are required",
    });
  }

  try {
    const { data, error } = await supabase
      .from("tournament_joins")
      .update({
        room_id: roomId,
        room_password: roomPassword,
      })
      .eq("match_key", matchKey)
      .select("id");

    if (error) {
      return res.status(500).json({
        success: false,
        message: error.message,
      });
    }

    tournamentRooms[matchKey] = { roomId, roomPassword };

    return res.json({
      success: true,
      matchKey,
      updated: data?.length || 0,
      roomId,
      roomPassword,
      message: "Room saved for this match!",
    });
  } catch (err) {
    console.error("ROOM SAVE ERROR:", err);
    return res.status(500).json({ success: false, message: "Save failed" });
  }
});



/* ============================= DELETE / CANCEL TOURNAMENT WITH REFUND ============================= */

const refundAndDeleteTournament = async (req, res) => {
  try {
    const tournamentId = cleanString(req.params.tournamentId);

    if (!tournamentId) {
      return res.status(400).json({
        success: false,
        message: "Tournament ID required",
      });
    }

    const { data, error } = await supabase.rpc(
      "admin_refund_and_delete_tournament",
      {
        p_tournament_id: tournamentId,
      }
    );

    if (error) {
      console.error("TOURNAMENT REFUND DELETE ERROR:", error);

      return res.status(400).json({
        success: false,
        message: error.message || "Tournament refund and deletion failed",
      });
    }

    // Tournament delete hua => cache turant saaf
    tournamentConfigCache.delete(tournamentId);

    return res.json({
      success: true,
      message: "Tournament deleted and player entry fees refunded successfully.",
      result: data,
    });

  } catch (err) {
    console.error("TOURNAMENT DELETE SERVER ERROR:", err);

    return res.status(500).json({
      success: false,
      message: "Server error during tournament deletion",
    });
  }
};


// Admin: permanently delete tournament with refunds
app.delete(
  "/api/admin/tournaments/:tournamentId",
  refundAndDeleteTournament
);


// Admin: cancel tournament, refund players and remove tournament data
app.post(
  "/api/admin/tournaments/:tournamentId/cancel",
  refundAndDeleteTournament
);





/* ============================= DELETE JOIN ============================= */
app.delete("/api/admin/tournament/:id", async (req, res) => {
  try {
    const joinId = cleanString(req.params.id);

    if (!joinId) {
      return res.status(400).json({
        success: false,
        message: "Join ID required",
      });
    }

    const { data, error } = await supabase
      .from("tournament_joins")
      .delete()
      .eq("id", joinId)
      .select("id, tournament_id, profile_id, match_key");

    if (error) {
      return res.status(500).json({ success: false, message: error.message });
    }

    return res.json({
      success: true,
      deleted: data?.length || 0,
    });
  } catch (err) {
    console.error("DELETE JOIN ERROR:", err);
    return res.status(500).json({ success: false });
  }
});

/* ============================= CREATE DEPOSIT ============================= */
// requireUser: profileId login token se aati hai
app.post("/api/deposit", requireUser, async (req, res) => {
  // body ke profileId par bharosa nahi: token wali profile_id hi use hogi
  const profileId = cleanString(req.player.profile_id);
  const amount = Number(req.body?.amount);
  const utr = cleanString(req.body?.utr);

  if (!profileId || !utr) {
    return res.status(400).json({
      success: false,
      message: "Missing required fields",
    });
  }

  if (!Number.isInteger(amount) || !ALLOWED_DEPOSIT_AMOUNTS.includes(amount)) {
    return res.status(400).json({
      success: false,
      message: "Invalid deposit amount",
    });
  }

  if (!/^\d{12}$/.test(utr)) {
    return res.status(400).json({
      success: false,
      message: "UTR must contain exactly 12 digits",
    });
  }

  if (!checkDepositRateLimit(profileId).allowed) {
    return res.status(429).json({
      success: false,
      message: "Too many deposit requests. Please try again later.",
    });
  }

  try {
    const account = await getUserAccount(profileId);

    if (!account.success) {
      return res.status(404).json({
        success: false,
        message: account.message,
      });
    }

    const user = account.user;

    if (user.verified === false) {
      return res.status(403).json({
        success: false,
        message: "Please verify your account first",
      });
    }

    const { data: existingUtr, error: utrError } = await supabase
      .from("DepositUser")
      .select("id, profile_id, status")
      .eq("utr", utr)
      .maybeSingle();

    if (utrError) {
      return res.status(500).json({
        success: false,
        message: "Could not verify UTR",
      });
    }

    if (existingUtr) {
      return res.status(409).json({
        success: false,
        message: "This UTR has already been submitted",
      });
    }

    const nowUTC = new Date().toISOString();

    const nowIST = format(
      new Date(),
      "dd/MM/yyyy, hh:mm:ss a",
      { timeZone: "Asia/Kolkata" }
    );

    const depositId = await generateUniqueDepositId();

    const { data, error } = await supabase
      .from("DepositUser")
      .insert([{
        deposit_id: depositId,
        profile_id: user.profile_id,
        name: cleanString(user.username) || "Unknown",
        email: cleanString(user.email) || "no-email",
        amount,
        utr,
        status: "pending",
        date: nowUTC,
        date_ist: nowIST,
      }])
      .select()
      .single();

    if (error) {
      console.error("DEPOSIT INSERT ERROR:", error);

      // Database constraint se duplicate UTR pakda gaya
      if (error.code === "23505") {
        const text = `${error.message || ""} ${error.details || ""}`;

        if (text.includes("deposit_id")) {
          return res.status(500).json({
            success: false,
            message: "Could not create deposit. Please try again.",
          });
        }

        return res.status(409).json({
          success: false,
          message: "This UTR has already been submitted",
        });
      }

      return res.status(500).json({
        success: false,
        message: "Deposit request could not be created",
      });
    }

    return res.json({
      success: true,
      deposit: {
        id: data.id,
        deposit_id: data.deposit_id,
        amount: data.amount,
        status: data.status,
        date: data.date,
        date_ist: data.date_ist,
      },
      message: "Deposit request submitted successfully",
    });
  } catch (err) {
    console.error("DEPOSIT ERROR:", err);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

/* ============================= APPROVE / REJECT DEPOSIT ============================= */
// requireAdmin + atomic Supabase RPC (approve_deposit / reject_deposit)
app.put("/api/admin/deposit-status/:id", requireAdmin, async (req, res) => {
  const status = cleanString(req.body?.status).toLowerCase();
  const depositId = Number(req.params.id);
  const adminId = cleanString(req.admin?.admin_id);

  // Ab sirf pending ko approve ya reject kiya ja sakta hai
  if (!["approved", "rejected"].includes(status)) {
    return res.status(400).json({
      success: false,
      message: "Status must be approved or rejected",
    });
  }

  if (!Number.isSafeInteger(depositId) || depositId <= 0) {
    return res.status(400).json({
      success: false,
      message: "Invalid deposit id",
    });
  }

  if (!adminId) {
    return res.status(401).json({
      success: false,
      message: "Admin identity missing. Please login again.",
    });
  }

  try {
    let rpcError = null;

    if (status === "approved") {
      const { error } = await supabase.rpc("approve_deposit", {
        p_deposit_id: depositId,
        p_admin_id: adminId,
      });

      rpcError = error;
    } else {
      const reason = cleanString(req.body?.reason).slice(0, 300);

      const { error } = await supabase.rpc("reject_deposit", {
        p_deposit_id: depositId,
        p_admin_id: adminId,
        p_reason: reason || null,
      });

      rpcError = error;
    }

    if (rpcError) {
      const message = String(rpcError.message || "");

      console.error("DEPOSIT RPC ERROR:", rpcError);

      if (message.includes("DEPOSIT_NOT_FOUND")) {
        return res.status(404).json({
          success: false,
          message: "Deposit not found",
        });
      }

      if (message.includes("DEPOSIT_NOT_PENDING")) {
        return res.status(409).json({
          success: false,
          message: "This deposit has already been processed",
        });
      }

      if (message.includes("USER_NOT_FOUND")) {
        return res.status(404).json({
          success: false,
          message: "User account not found",
        });
      }

      if (message.includes("INVALID_AMOUNT")) {
        return res.status(400).json({
          success: false,
          message: "Invalid deposit amount",
        });
      }

      return res.status(500).json({
        success: false,
        message: "Deposit could not be processed",
      });
    }

    const { data: updatedDeposit, error: fetchError } = await supabase
      .from("DepositUser")
      .select("*")
      .eq("id", depositId)
      .single();

    if (fetchError || !updatedDeposit) {
      // RPC ho chuka hai, bas latest row nahi mili
      return res.json({
        success: true,
        deposit: { id: depositId, status },
      });
    }

    return res.json({
      success: true,
      deposit: updatedDeposit,
    });
  } catch (err) {
    console.error("APPROVE ERROR:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
});

/* ============================= DELETE DEPOSIT ============================= */
app.delete("/api/admin/deposit/:id", requireAdmin, async (req, res) => {
  try {
    const { error } = await supabase
      .from("DepositUser")
      .delete()
      .eq("id", req.params.id);

    if (error) {
      return res.status(500).json({
        success: false,
        message: error.message,
      });
    }

    return res.json({ success: true });
  } catch (err) {
    console.error("DELETE DEPOSIT ERROR:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
});

/* ============================= USER DEPOSITS ============================= */
// requireUser: user ko sirf apni history milegi
app.get("/api/deposits", requireUser, async (req, res) => {
  res.set({
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    Pragma: "no-cache",
    Expires: "0",
  });

  try {
    // query ke profileId par bharosa nahi: token wali profile_id use hogi
    const profileId = cleanString(req.player.profile_id);

    if (!profileId) {
      return res.status(400).json({
        success: false,
        message: "Valid profileId required",
        deposits: [],
      });
    }

    const { data, error } = await supabase
      .from("DepositUser")
      .select("*")
      .eq("profile_id", profileId)
      .order("date", { ascending: false });

    if (error) {
      return res.status(500).json({
        success: false,
        message: "Could not load deposit history",
        deposits: [],
      });
    }

    return res.json({
      success: true,
      profileId,
      deposits: data || [],
    });
  } catch (err) {
    console.error("GET DEPOSITS ERROR:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
      deposits: [],
    });
  }
});

/* ============================= ADMIN DEPOSITS ============================= */
app.get("/api/admin/deposits", requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("DepositUser")
      .select("*")
      .order("date", { ascending: false });

    if (error) {
      return res.status(500).json({ deposits: [] });
    }

    return res.json({ deposits: data || [] });
  } catch (err) {
    console.error("ADMIN DEPOSITS ERROR:", err);
    return res.status(500).json({ deposits: [] });
  }
});

/* ============================= SERVER START ============================= */
const PORT = process.env.PORT || 5002;

app.listen(PORT, "0.0.0.0", () => {
  console.log("======================================");
  console.log("BGMI SERVER RUNNING ON PORT", PORT);
  console.log(`Health: http://localhost:${PORT}/health`);
  console.log("Tournament configuration: DATABASE DYNAMIC (5 sec cache)");
  console.log("Entry fee: FROM create_tournament (fresh on join)");
  console.log("Slots: FROM create_tournament");
  console.log("Date/time: DATABASE VALIDATED");
  console.log("Match key: NORMALIZED HH:MM:SS");
  console.log("Wallet deduction: ACTIVE");
  console.log("Failed join refund: ACTIVE");
  console.log("Deposit APIs: ACTIVE (user + admin auth)");
  console.log("Deposit approval: ATOMIC RPC");
  console.log("My Matches: PROFILE FILTER");
  console.log("Batch status endpoint: /api/tournaments-status");
  console.log("Response compression: ACTIVE");
  console.log("Room storage: SUPABASE");
  console.log("======================================");
});