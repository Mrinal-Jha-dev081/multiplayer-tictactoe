// ============================================================================
// Multiplayer Tic-Tac-Toe — Nakama Server Module
// Server-authoritative game logic with matchmaking, leaderboard & timer mode
// ============================================================================

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TICK_RATE = 5; // ticks per second
const TURN_TIMEOUT_TICKS = 30 * TICK_RATE; // 30 seconds in ticks
const MAX_PLAYERS = 2;
const BOARD_SIZE = 9;

const LEADERBOARD_ID = "global_wins";
const STREAK_LEADERBOARD_ID = "win_streaks";

// OpCodes for client ↔ server messages
const OpCode = {
  MOVE: 1,
  STATE_UPDATE: 2,
  GAME_OVER: 3,
  OPPONENT_LEFT: 4,
  MATCH_READY: 5,
  TIMER_TICK: 6,
  REJECTED: 7,
} as const;

// Winning lines
const WIN_LINES: number[][] = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8], // rows
  [0, 3, 6], [1, 4, 7], [2, 5, 8], // cols
  [0, 4, 8], [2, 4, 6],            // diags
];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface PlayerInfo {
  presence: nkruntime.Presence;
  mark: number;        // 1 = X, 2 = O
  displayName: string;
  userId: string;
}

interface MatchLabel {
  open: number; // 1 = true, 0 = false
  timed: number; // 1 = true, 0 = false
  players: number;
}

interface MatchState {
  board: number[];
  players: { [userId: string]: PlayerInfo };
  playerOrder: string[]; // userId list, index 0 = X, index 1 = O
  currentTurnIndex: number;
  phase: "waiting" | "playing" | "finished";
  winner: number;   // 0 = draw, 1 = X, 2 = O, -1 = none yet
  winningLine: number[];
  timedMode: boolean;
  turnTicksRemaining: number;
  tickCount: number;
  label: MatchLabel;
  emptyTicks: number;
}

interface MoveMessage {
  position: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function checkWinner(board: number[]): { winner: number; line: number[] } {
  for (const line of WIN_LINES) {
    const [a, b, c] = line;
    if (board[a] !== 0 && board[a] === board[b] && board[b] === board[c]) {
      return { winner: board[a], line };
    }
  }
  // Check draw
  if (board.every((cell) => cell !== 0)) {
    return { winner: 0, line: [] };
  }
  return { winner: -1, line: [] };
}

function buildStateMessage(state: MatchState): string {
  return JSON.stringify({
    board: state.board,
    currentTurn: state.playerOrder[state.currentTurnIndex] || null,
    currentMark: state.currentTurnIndex + 1,
    phase: state.phase,
    players: Object.entries(state.players).map(([uid, p]) => ({
      userId: uid,
      displayName: p.displayName,
      mark: p.mark,
    })),
    timedMode: state.timedMode,
    turnTicksRemaining: state.turnTicksRemaining,
    turnSecondsRemaining: Math.ceil(state.turnTicksRemaining / TICK_RATE),
  });
}

function buildGameOverMessage(
  state: MatchState,
  reason: string
): string {
  let winnerUserId: string | null = null;
  if (state.winner > 0) {
    const entry = Object.entries(state.players).find(
      ([, p]) => p.mark === state.winner
    );
    if (entry) winnerUserId = entry[0];
  }
  return JSON.stringify({
    winner: state.winner,
    winnerUserId,
    winningLine: state.winningLine,
    board: state.board,
    reason,
  });
}

// ---------------------------------------------------------------------------
// Match Handler
// ---------------------------------------------------------------------------

const matchInit: nkruntime.MatchInitFunction = function (
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  params: { [key: string]: string }
): { state: nkruntime.MatchState; tickRate: number; label: string } {
  const timedMode = params["timed"] === "true";

  const label: MatchLabel = {
    open: 1,
    timed: timedMode ? 1 : 0,
    players: 0,
  };

  const state: MatchState = {
    board: new Array(BOARD_SIZE).fill(0),
    players: {},
    playerOrder: [],
    currentTurnIndex: 0,
    phase: "waiting",
    winner: -1,
    winningLine: [],
    timedMode,
    turnTicksRemaining: TURN_TIMEOUT_TICKS,
    tickCount: 0,
    label,
    emptyTicks: 0,
  };

  logger.info("Match created. Timed mode: %s", timedMode.toString());

  return {
    state,
    tickRate: TICK_RATE,
    label: JSON.stringify(label),
  };
};

const matchJoinAttempt: nkruntime.MatchJoinAttemptFunction = function (
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  dispatcher: nkruntime.MatchDispatcher,
  tick: number,
  state_: nkruntime.MatchState,
  presence: nkruntime.Presence,
  metadata: { [key: string]: any }
): { state: nkruntime.MatchState; accept: boolean; rejectMessage?: string } {
  const state = state_ as MatchState;

  // Allow rejoin if already a player
  if (state.players[presence.userId]) {
    return { state, accept: true };
  }

  if (state.playerOrder.length >= MAX_PLAYERS) {
    return {
      state,
      accept: false,
      rejectMessage: "Match is full",
    };
  }

  if (state.phase === "finished") {
    return {
      state,
      accept: false,
      rejectMessage: "Match has ended",
    };
  }

  return { state, accept: true };
};

const matchJoin: nkruntime.MatchJoinFunction = function (
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  dispatcher: nkruntime.MatchDispatcher,
  tick: number,
  state_: nkruntime.MatchState,
  presences: nkruntime.Presence[]
): { state: nkruntime.MatchState } | null {
  const state = state_ as MatchState;

  for (const presence of presences) {
    // Skip if already registered (rejoin)
    if (state.players[presence.userId]) {
      state.players[presence.userId].presence = presence;
      logger.info("Player rejoined: %s", presence.userId);
      continue;
    }

    // Get account info for display name
    let displayName = "Player " + (state.playerOrder.length + 1);
    try {
      const account = nk.accountGetId(presence.userId);
      if (account.user.displayName) {
        displayName = account.user.displayName;
      } else if (account.user.username) {
        displayName = account.user.username;
      }
    } catch (e) {
      logger.warn("Could not fetch account for %s", presence.userId);
    }

    const mark = state.playerOrder.length + 1; // 1=X, 2=O
    state.players[presence.userId] = {
      presence,
      mark,
      displayName,
      userId: presence.userId,
    };
    state.playerOrder.push(presence.userId);
    logger.info(
      "Player %s joined as %s (mark %d)",
      displayName,
      presence.userId,
      mark
    );
  }

  // Update label
  state.label.players = state.playerOrder.length;
  if (state.playerOrder.length >= MAX_PLAYERS) {
    state.label.open = 0;
  }
  dispatcher.matchLabelUpdate(JSON.stringify(state.label));

  // Start game when 2 players are in
  if (
    state.playerOrder.length === MAX_PLAYERS &&
    state.phase === "waiting"
  ) {
    state.phase = "playing";
    state.currentTurnIndex = 0;
    state.turnTicksRemaining = TURN_TIMEOUT_TICKS;

    logger.info("Match starting!");

    // Send match ready to all
    const allPresences = Object.values(state.players).map((p) => p.presence);
    dispatcher.broadcastMessage(
      OpCode.MATCH_READY,
      buildStateMessage(state),
      allPresences
    );
  } else {
    // Send current state to the joining player
    const joiningPresences = presences.map(
      (p) => state.players[p.userId]?.presence
    ).filter(Boolean) as nkruntime.Presence[];
    if (joiningPresences.length > 0) {
      dispatcher.broadcastMessage(
        OpCode.STATE_UPDATE,
        buildStateMessage(state),
        joiningPresences
      );
    }
  }

  return { state };
};

const matchLeave: nkruntime.MatchLeaveFunction = function (
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  dispatcher: nkruntime.MatchDispatcher,
  tick: number,
  state_: nkruntime.MatchState,
  presences: nkruntime.Presence[]
): { state: nkruntime.MatchState } | null {
  const state = state_ as MatchState;

  for (const presence of presences) {
    logger.info("Player left: %s", presence.userId);

    if (state.phase === "playing") {
      // Award win to the remaining player
      const remainingPlayer = Object.entries(state.players).find(
        ([uid]) => uid !== presence.userId
      );

      if (remainingPlayer) {
        state.winner = remainingPlayer[1].mark;
        state.phase = "finished";

        dispatcher.broadcastMessage(
          OpCode.OPPONENT_LEFT,
          JSON.stringify({ leftUserId: presence.userId }),
          [remainingPlayer[1].presence]
        );

        dispatcher.broadcastMessage(
          OpCode.GAME_OVER,
          buildGameOverMessage(state, "opponent_left"),
          [remainingPlayer[1].presence]
        );

        // Update leaderboard
        updateLeaderboard(nk, logger, remainingPlayer[0], presence.userId);
      }
    }

    delete state.players[presence.userId];
  }

  // Update label
  state.label.players = Object.keys(state.players).length;
  state.label.open =
    state.label.players < MAX_PLAYERS && state.phase !== "finished" ? 1 : 0;
  dispatcher.matchLabelUpdate(JSON.stringify(state.label));

  return { state };
};

const matchLoop: nkruntime.MatchLoopFunction = function (
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  dispatcher: nkruntime.MatchDispatcher,
  tick: number,
  state_: nkruntime.MatchState,
  messages: nkruntime.MatchMessage[]
): { state: nkruntime.MatchState } | null {
  const state = state_ as MatchState;
  state.tickCount++;

  // Terminate if empty for too long
  if (Object.keys(state.players).length === 0) {
    state.emptyTicks++;
    if (state.emptyTicks > TICK_RATE * 30) {
      return null; // terminate match
    }
    return { state };
  }
  state.emptyTicks = 0;

  // Terminate finished matches after a delay
  if (state.phase === "finished") {
    if (state.tickCount % (TICK_RATE * 10) === 0) {
      return null; // terminate after 10 seconds
    }
    return { state };
  }

  // Only process moves during playing phase
  if (state.phase !== "playing") {
    return { state };
  }

  // Timer countdown for timed mode
  if (state.timedMode) {
    state.turnTicksRemaining--;

    // Broadcast timer every second
    if (state.turnTicksRemaining % TICK_RATE === 0) {
      const allPresences = Object.values(state.players).map((p) => p.presence);
      dispatcher.broadcastMessage(
        OpCode.TIMER_TICK,
        JSON.stringify({
          secondsRemaining: Math.ceil(state.turnTicksRemaining / TICK_RATE),
          currentTurn: state.playerOrder[state.currentTurnIndex],
        }),
        allPresences
      );
    }

    // Time's up — forfeit
    if (state.turnTicksRemaining <= 0) {
      const timeoutUserId = state.playerOrder[state.currentTurnIndex];
      const otherIndex = state.currentTurnIndex === 0 ? 1 : 0;
      const winnerUserId = state.playerOrder[otherIndex];

      state.winner = state.players[winnerUserId].mark;
      state.phase = "finished";

      const allPresences = Object.values(state.players).map((p) => p.presence);
      dispatcher.broadcastMessage(
        OpCode.GAME_OVER,
        buildGameOverMessage(state, "timeout"),
        allPresences
      );

      updateLeaderboard(nk, logger, winnerUserId, timeoutUserId);
      logger.info("Player %s timed out. %s wins!", timeoutUserId, winnerUserId);
      return { state };
    }
  }

  // Process messages (moves)
  for (const message of messages) {
    if (message.opCode !== OpCode.MOVE) continue;

    const senderId = message.sender.userId;

    // Validate it's the sender's turn
    if (state.playerOrder[state.currentTurnIndex] !== senderId) {
      dispatcher.broadcastMessage(
        OpCode.REJECTED,
        JSON.stringify({ reason: "Not your turn" }),
        [message.sender]
      );
      continue;
    }

    // Parse move
    let move: MoveMessage;
    try {
      move = JSON.parse(
        nk.binaryToString(message.data)
      ) as MoveMessage;
    } catch {
      dispatcher.broadcastMessage(
        OpCode.REJECTED,
        JSON.stringify({ reason: "Invalid message format" }),
        [message.sender]
      );
      continue;
    }

    // Validate position
    if (
      move.position < 0 ||
      move.position >= BOARD_SIZE ||
      !Number.isInteger(move.position)
    ) {
      dispatcher.broadcastMessage(
        OpCode.REJECTED,
        JSON.stringify({ reason: "Invalid position" }),
        [message.sender]
      );
      continue;
    }

    // Validate cell is empty
    if (state.board[move.position] !== 0) {
      dispatcher.broadcastMessage(
        OpCode.REJECTED,
        JSON.stringify({ reason: "Cell already occupied" }),
        [message.sender]
      );
      continue;
    }

    // Apply move
    const playerMark = state.players[senderId].mark;
    state.board[move.position] = playerMark;

    logger.info(
      "Player %s placed %s at position %d",
      senderId,
      playerMark === 1 ? "X" : "O",
      move.position
    );

    // Check win condition
    const result = checkWinner(state.board);

    if (result.winner !== -1) {
      // Game over
      state.winner = result.winner;
      state.winningLine = result.line;
      state.phase = "finished";

      const allPresences = Object.values(state.players).map((p) => p.presence);
      dispatcher.broadcastMessage(
        OpCode.GAME_OVER,
        buildGameOverMessage(state, result.winner === 0 ? "draw" : "win"),
        allPresences
      );

      // Update leaderboard for non-draw
      if (result.winner !== 0) {
        const winnerEntry = Object.entries(state.players).find(
          ([, p]) => p.mark === result.winner
        );
        const loserEntry = Object.entries(state.players).find(
          ([, p]) => p.mark !== result.winner
        );
        if (winnerEntry && loserEntry) {
          updateLeaderboard(nk, logger, winnerEntry[0], loserEntry[0]);
        }
      }
      return { state };
    }

    // Switch turns
    state.currentTurnIndex = state.currentTurnIndex === 0 ? 1 : 0;
    state.turnTicksRemaining = TURN_TIMEOUT_TICKS;

    // Broadcast updated state
    const allPresences = Object.values(state.players).map((p) => p.presence);
    dispatcher.broadcastMessage(
      OpCode.STATE_UPDATE,
      buildStateMessage(state),
      allPresences
    );
  }

  return { state };
};

const matchSignal: nkruntime.MatchSignalFunction = function (
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  dispatcher: nkruntime.MatchDispatcher,
  tick: number,
  state_: nkruntime.MatchState,
  data: string
): { state: nkruntime.MatchState; data?: string } | null {
  return { state: state_ };
};

const matchTerminate: nkruntime.MatchTerminateFunction = function (
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  dispatcher: nkruntime.MatchDispatcher,
  tick: number,
  state_: nkruntime.MatchState,
  graceSeconds: number
): { state: nkruntime.MatchState } | null {
  const state = state_ as MatchState;
  logger.info("Match terminating");

  if (state.phase === "playing") {
    const allPresences = Object.values(state.players).map((p) => p.presence);
    dispatcher.broadcastMessage(
      OpCode.GAME_OVER,
      JSON.stringify({ winner: 0, reason: "match_terminated" }),
      allPresences
    );
  }

  return null;
};

// ---------------------------------------------------------------------------
// Leaderboard
// ---------------------------------------------------------------------------

function updateLeaderboard(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  winnerUserId: string,
  loserUserId: string
): void {
  try {
    // Increment winner's score on global leaderboard
    nk.leaderboardRecordWrite(LEADERBOARD_ID, winnerUserId, undefined, 1);

    // Update player stats in storage
    updatePlayerStats(nk, logger, winnerUserId, true);
    updatePlayerStats(nk, logger, loserUserId, false);
  } catch (e) {
    logger.error("Failed to update leaderboard: %s", JSON.stringify(e));
  }
}

function updatePlayerStats(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  userId: string,
  won: boolean
): void {
  const collection = "player_stats";
  const key = "stats";

  let stats = { wins: 0, losses: 0, streak: 0, bestStreak: 0, totalGames: 0 };

  try {
    const result = nk.storageRead([
      { collection, key, userId },
    ]);
    if (result.length > 0 && result[0].value) {
      stats = result[0].value as typeof stats;
    }
  } catch {
    // First time — use defaults
  }

  stats.totalGames++;
  if (won) {
    stats.wins++;
    stats.streak++;
    if (stats.streak > stats.bestStreak) {
      stats.bestStreak = stats.streak;
    }
  } else {
    stats.losses++;
    stats.streak = 0;
  }

  nk.storageWrite([
    {
      collection,
      key,
      userId,
      value: stats,
      permissionRead: 2, // public read
      permissionWrite: 0, // server only write
    },
  ]);

  // Update streak leaderboard
  try {
    nk.leaderboardRecordWrite(
      STREAK_LEADERBOARD_ID,
      userId,
      undefined,
      stats.bestStreak,
      undefined,
      { wins: stats.wins, losses: stats.losses }
    );
  } catch (e) {
    logger.warn("Could not write streak leaderboard: %s", JSON.stringify(e));
  }
}

// ---------------------------------------------------------------------------
// RPCs
// ---------------------------------------------------------------------------

/**
 * RPC: find_match
 * Finds an open match or creates a new one.
 * Body: { "timed": true/false }
 */
const findMatchRpc: nkruntime.RpcFunction = function (
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string
): string {
  let timed = false;
  if (payload) {
    try {
      const body = JSON.parse(payload);
      timed = !!body.timed;
    } catch {
      // default to classic
    }
  }

  // Search for open matches without strict query filters
  const matches = nk.matchList(20, true, null, 0, 1, null);

  for (const match of matches) {
    if (match.label) {
      try {
        const label = JSON.parse(match.label) as MatchLabel;
        if (label.open === 1 && label.timed === (timed ? 1 : 0)) {
          logger.info("Found existing match: %s", match.matchId);
          return JSON.stringify({ matchId: match.matchId, created: false });
        }
      } catch (e) {
        // ignore parse error and check next match
      }
    }
  }


  // Create new match
  const matchId = nk.matchCreate("tic_tac_toe", {
    timed: (timed ? 1 : 0).toString(),
  });
  logger.info("Created new match: %s", matchId);
  return JSON.stringify({ matchId, created: true });
};

/**
 * RPC: create_match
 * Creates a new match explicitly.
 * Body: { "timed": true/false }
 */
const createMatchRpc: nkruntime.RpcFunction = function (
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string
): string {
  let timed = false;
  if (payload) {
    try {
      const body = JSON.parse(payload);
      timed = !!body.timed;
    } catch {
      // default
    }
  }

  const matchId = nk.matchCreate("tic_tac_toe", {
    timed: (timed ? 1 : 0).toString(),
  });
  logger.info("Created match via RPC: %s", matchId);
  return JSON.stringify({ matchId, created: true });
};

/**
 * RPC: get_leaderboard
 * Returns top players from the leaderboard.
 * Body: { "limit": 20 }
 */
const getLeaderboardRpc: nkruntime.RpcFunction = function (
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string
): string {
  let limit = 20;
  if (payload) {
    try {
      const body = JSON.parse(payload);
      if (body.limit && body.limit > 0 && body.limit <= 100) {
        limit = body.limit;
      }
    } catch {
      // use default
    }
  }

  const records = nk.leaderboardRecordsList(LEADERBOARD_ID, undefined, limit);

  // Enrich with stats
  const enriched = (records.records || []).map((record) => {
    let stats = { wins: 0, losses: 0, streak: 0, bestStreak: 0, totalGames: 0 };
    try {
      const storageResult = nk.storageRead([
        { collection: "player_stats", key: "stats", userId: record.ownerId },
      ]);
      if (storageResult.length > 0 && storageResult[0].value) {
        stats = storageResult[0].value as typeof stats;
      }
    } catch {
      // use defaults
    }

    return {
      rank: record.rank,
      userId: record.ownerId,
      username: record.username?.value || "Unknown",
      score: record.score,
      stats,
    };
  });

  return JSON.stringify({ records: enriched });
};

/**
 * RPC: get_player_stats
 * Returns stats for the current user.
 */
const getPlayerStatsRpc: nkruntime.RpcFunction = function (
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string
): string {
  const userId = ctx.userId;
  if (!userId) {
    throw Error("Must be authenticated");
  }

  let stats = { wins: 0, losses: 0, streak: 0, bestStreak: 0, totalGames: 0 };
  try {
    const result = nk.storageRead([
      { collection: "player_stats", key: "stats", userId },
    ]);
    if (result.length > 0 && result[0].value) {
      stats = result[0].value as typeof stats;
    }
  } catch {
    // defaults
  }

  return JSON.stringify(stats);
};

// ---------------------------------------------------------------------------
// Module Initialization
// ---------------------------------------------------------------------------

function InitModule(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  initializer: nkruntime.Initializer
) {
  logger.info("===== Tic-Tac-Toe Module Loading =====");

  // Register match handler
  initializer.registerMatch("tic_tac_toe", {
    matchInit: matchInit,
    matchJoinAttempt: matchJoinAttempt,
    matchJoin: matchJoin,
    matchLeave: matchLeave,
    matchLoop: matchLoop,
    matchSignal: matchSignal,
    matchTerminate: matchTerminate,
  });

  // Register RPCs
  initializer.registerRpc("find_match", findMatchRpc);
  initializer.registerRpc("create_match", createMatchRpc);
  initializer.registerRpc("get_leaderboard", getLeaderboardRpc);
  initializer.registerRpc("get_player_stats", getPlayerStatsRpc);

  // Create leaderboards (using string values directly — nkruntime enums are compile-time only)
  try {
    nk.leaderboardCreate(LEADERBOARD_ID, false, "descending" as nkruntime.SortOrder, "increment" as nkruntime.Operator);
    logger.info("Created leaderboard: %s", LEADERBOARD_ID);
  } catch {
    logger.info("Leaderboard %s already exists", LEADERBOARD_ID);
  }

  try {
    nk.leaderboardCreate(STREAK_LEADERBOARD_ID, false, "descending" as nkruntime.SortOrder, "best" as nkruntime.Operator);
    logger.info("Created leaderboard: %s", STREAK_LEADERBOARD_ID);
  } catch {
    logger.info("Leaderboard %s already exists", STREAK_LEADERBOARD_ID);
  }

  logger.info("===== Tic-Tac-Toe Module Loaded =====");
}
