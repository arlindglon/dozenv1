import { NextRequest, NextResponse } from 'next/server';
import { RouletteEngine } from '@/lib/roulette/engine';
import { getDozen } from '@/lib/roulette/types';
import * as dbService from '@/lib/roulette/db-service';
import { db } from '@/lib/db';
import { ensureXGBoostRunning } from '@/lib/xgboost-lazy-start';

// In-memory engine storage per session
const engines = new Map<string, RouletteEngine>();
// Track how many historical spins were replayed into each session's engine
const historyLoadCounts = new Map<string, number>();

async function getOrCreateEngine(sessionId: string): Promise<RouletteEngine> {
  if (!engines.has(sessionId)) {
    const engine = new RouletteEngine();

    // Load historical spins from the database and replay them through the engine
    // This rebuilds the engine's in-memory state (PatternLearner, Markov chains,
    // Bayesian engine, GapAnalyzer, etc.) so that cross-session learning works.
    try {
      // Load ALL historical spins - no limit! Cross-session learning needs full history
      const historicalSpins = await dbService.getAllSpins();
      if (historicalSpins.length > 0) {
        // Spins come in descending order (newest first) from DB,
        // but we need chronological order (oldest first) for replay
        const chronological = [...historicalSpins].reverse();
        let replayedCount = 0;
        for (const spin of chronological) {
          // Replay spin through the engine to rebuild internal state.
          // We do NOT save these to DB or verify predictions —
          // the addSpin method only updates in-memory subsystems,
          // and the caller (this route handler) is responsible for DB writes.
          engine.addSpin(spin.number);
          replayedCount++;
        }
        historyLoadCounts.set(sessionId, replayedCount);
        console.log(`[RouletteAPI] Replayed ${replayedCount} historical spins into engine for session '${sessionId}'`);
      } else {
        historyLoadCounts.set(sessionId, 0);
      }
    } catch (error) {
      console.error('[RouletteAPI] Failed to load historical spins:', error);
      historyLoadCounts.set(sessionId, 0);
    }

    engines.set(sessionId, engine);
  }
  return engines.get(sessionId)!;
}

/** Reload history from DB into the current engine, replacing its state */
async function reloadHistoryIntoEngine(sessionId: string): Promise<{ replayedCount: number }> {
  const engine = new RouletteEngine();

  let replayedCount = 0;
  try {
    // Load ALL historical spins - no limit! Cross-session learning needs full history
    const historicalSpins = await dbService.getAllSpins();
    if (historicalSpins.length > 0) {
      const chronological = [...historicalSpins].reverse();
      for (const spin of chronological) {
        engine.addSpin(spin.number);
        replayedCount++;
      }
    }
  } catch (error) {
    console.error('[RouletteAPI] Failed to reload historical spins:', error);
  }

  engines.set(sessionId, engine);
  historyLoadCounts.set(sessionId, replayedCount);
  console.log(`[RouletteAPI] Reloaded ${replayedCount} historical spins into engine for session '${sessionId}'`);

  return { replayedCount };
}

/** Compute dozen distribution from spins */
function computeDozenDistribution(engine: RouletteEngine): Record<number, number> {
  const spins = engine.getRecentSpins(9999);
  const dist: Record<number, number> = { 0: 0, 1: 0, 2: 0, 3: 0 };
  for (const s of spins) {
    const d = getDozen(s.number);
    dist[d] = (dist[d] || 0) + 1;
  }
  return dist;
}

/** Determine context for miss pattern tracking */
function getContextFromEngine(engine: RouletteEngine): {
  patternType: string;
  entropy: number;
  gapStatus: string;
  streakStatus: string;
  recentSequence: number[];
} {
  const stats = engine.getStats();
  const recentSpins = engine.getRecentSpins(10);
  const recentSequence = recentSpins.map(s => getDozen(s.number)).filter(d => d !== 0);

  return {
    patternType: stats.entropy?.noiseLevel === 'low' ? 'strong-pattern' : 'weak-pattern',
    entropy: stats.entropy?.recentEntropy ?? 1.585,
    gapStatus: stats.anomaly?.isAnomaly ? 'critical' : 'normal',
    streakStatus: recentSequence.length >= 3 && new Set(recentSequence.slice(-3)).size === 1 ? 'hot' : 'none',
    recentSequence,
  };
}

// =============================================================================
// XGBoost Integration — Call Python service
// =============================================================================

interface XGBoostPrediction {
  predicted_dozens: number[];
  confidence: number;
  dozen_probabilities: Record<string, number>;
  model_version: string;
  source: string;
}

/** Get the XGBoost server URL from database settings, with auto-detection fallback */
async function getXGBoostServerUrl(): Promise<string | null> {
  try {
    const setting = await db.settings.findUnique({ where: { key: 'xgboostServerUrl' } });
    const url = setting?.value ?? null;
    if (url) return url.replace(/\/+$/, ''); // strip trailing slashes
    // Auto-detect: try localhost:3030
    try {
      const res = await fetch('http://localhost:3030/api/status', { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const data = await res.json();
        if (data.status === 'ok') {
          await setSetting('xgboostServerUrl', 'http://localhost:3030');
          return 'http://localhost:3030';
        }
      }
    } catch { /* not available */ }
    return null;
  } catch {
    return null;
  }
}

/** Check if XGBoost is enabled in settings */
async function isXGBoostEnabled(): Promise<boolean> {
  try {
    const setting = await db.settings.findUnique({ where: { key: 'xgboostEnabled' } });
    return setting?.value === 'true';
  } catch {
    return false;
  }
}

/** Call XGBoost service for prediction (with auto-start) */
async function getXGBoostPrediction(
  serverUrl: string,
  recentSpins: number[]
): Promise<XGBoostPrediction | null> {
  try {
    const baseUrl = serverUrl.replace(/\/+$/, '');
    const url = `${baseUrl}/api/predict`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recentSpins }),
      signal: AbortSignal.timeout(2000), // Fast 2-second timeout — don't block the main request
    });
    const data = await res.json();
    if (data.success) {
      return {
        predicted_dozens: data.predicted_dozens,
        confidence: data.confidence,
        dozen_probabilities: data.dozen_probabilities,
        model_version: data.model_version,
        source: data.source,
      };
    }
    return null;
  } catch (error) {
    // XGBoost service not available — try auto-start in background (non-blocking)
    // Don't wait for auto-start; just return null and try again next time
    ensureXGBoostRunning().catch(() => {}); // Fire and forget
    return null;
  }
}

/** Train XGBoost model with historical data */
async function trainXGBoostModel(
  serverUrl: string,
  spins: { number: number; dozen: number }[]
): Promise<{ success: boolean; accuracy?: number; error?: string }> {
  try {
    const url = `${serverUrl.replace(/\/+$/, '')}/api/train`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spins }),
      signal: AbortSignal.timeout(300000), // 5 minute timeout for large dataset training
    });
    const data = await res.json();
    return {
      success: data.success,
      accuracy: data.accuracy,
      error: data.error,
    };
  } catch (error) {
    console.error('XGBoost training error:', error);
    return { success: false, error: String(error) };
  }
}

/** Get XGBoost service status (quick check, no auto-start blocking) */
async function getXGBoostStatus(serverUrl: string): Promise<Record<string, unknown> | null> {
  try {
    const url = `${serverUrl.replace(/\/+$/, '')}/api/status`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(2000), // Quick timeout
    });
    return await res.json();
  } catch {
    // Try auto-start in background (non-blocking)
    ensureXGBoostRunning().catch(() => {});
    return null;
  }
}

/** Analyze misses using XGBoost service */
async function analyzeMissesWithXGBoost(
  serverUrl: string,
  spins: { number: number; dozen: number }[],
  predictions: Record<string, unknown>[]
): Promise<Record<string, unknown> | null> {
  try {
    const url = `${serverUrl.replace(/\/+$/, '')}/api/analyze-misses`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spins, predictions }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json();
    return data;
  } catch {
    return null;
  }
}

// =============================================================================
// Settings Helpers
// =============================================================================

async function getSetting(key: string): Promise<string | null> {
  try {
    const setting = await db.settings.findUnique({ where: { key } });
    return setting?.value ?? null;
  } catch {
    return null;
  }
}

async function setSetting(key: string, value: string): Promise<void> {
  await db.settings.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  });
}

// =============================================================================
// API Route Handler
// =============================================================================

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { action, number, numbers, sessionId } = body;

    const sid = sessionId || 'default';
    const engine = await getOrCreateEngine(sid);

    switch (action) {
      case 'addSpin': {
        if (typeof number !== 'number' || number < 0 || number > 36) {
          return NextResponse.json({ error: 'Invalid number. Must be 0-36.' }, { status: 400 });
        }

        // 1. Save spin to database
        const spinId = await dbService.saveSpin(number, getDozen(number), sid);

        // 2. Verify pending predictions with this spin
        const dozen = getDozen(number);
        const verificationResults = await dbService.verifyPendingPredictions(spinId, dozen);

        // 3. Record miss patterns for any wrong predictions
        const currentContext = getContextFromEngine(engine);
        for (const vr of verificationResults) {
          const contextKey = `${vr.patternType}:${currentContext.entropy < 1.0 ? 'low' : currentContext.entropy < 1.3 ? 'medium' : 'high'}:${currentContext.gapStatus}:${currentContext.streakStatus}`;

          // Record system performance
          await dbService.recordSystemPerformance(vr.systemLabel, contextKey, vr.wasWin);

          if (!vr.wasWin) {
            // Record the miss pattern
            await dbService.recordMissPattern(
              `${vr.patternType}:${vr.source}`,
              dozen,
              vr.predictedDozens,
              {
                entropy: currentContext.entropy,
                gapStatus: currentContext.gapStatus,
                streakStatus: currentContext.streakStatus,
                patternType: vr.patternType,
              },
              currentContext.recentSequence,
              determineMissType(vr, currentContext),
              computeMissSeverity(vr.confidence)
            );
          }
        }

        // 4. Get learning insights BEFORE making new prediction
        const learningInsights = await dbService.generateLearningInsights(currentContext);

        // 4.5 ★ PASS learning insights INTO the engine so it can learn from history!
        // This is the critical step that was missing — the engine now uses
        // dozenBlacklist, dozenBoost, and preventionRules from the database
        // to proactively avoid predictions that historically fail.
        engine.updateLearningInsights({
          dozenBlacklist: learningInsights.dozenBlacklist || [],
          dozenBoost: learningInsights.dozenBoost || [],
          confidenceAdjustment: learningInsights.confidenceAdjustment || 0,
          preventionRules: learningInsights.preventionRules || [],
        });

        // 5. Add spin to engine
        const result = engine.addSpin(number);
        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();
        const dozenDist = computeDozenDistribution(engine);
        const history = engine.getHistory();

        // 6. Save new prediction to database
        if (result.prediction) {
          const pred = result.prediction;
          if (pred.combined?.dozens) {
            await dbService.savePrediction(
              spinId,
              pred.combined.dozens,
              pred.patternType || 'unknown',
              pred.combined.confidence || 0.5,
              pred.combined.source || 'combined',
              'combined'
            );
          }
          if (pred.system1?.dozens) {
            await dbService.savePrediction(spinId, pred.system1.dozens, pred.system1.patternType, pred.system1.confidence, pred.system1.source || 'system1', 'system1');
          }
          if (pred.system2?.dozens) {
            await dbService.savePrediction(spinId, pred.system2.dozens, pred.system2.patternType, pred.system2.confidence, pred.system2.source || 'system2', 'system2');
          }
          if (pred.system3?.dozens) {
            await dbService.savePrediction(spinId, pred.system3.dozens, pred.system3.patternType, pred.system3.confidence, pred.system3.source || 'system3', 'system3');
          }
        }

        // 7. Save pattern memory to database periodically (every 5 spins)
        if (stats.totalSpins % 5 === 0) {
          const patternMemory = engine.getPatternMemory();
          if (patternMemory && patternMemory.length > 0) {
            await dbService.bulkSavePatternMemory(patternMemory);
          }
        }

        // 8. Get XGBoost prediction if enabled
        let xgboostPrediction: XGBoostPrediction | null = null;
        const xgboostUrl = await getXGBoostServerUrl();
        const xgboostEnabled = await isXGBoostEnabled();
        if (xgboostEnabled && xgboostUrl) {
          const spinNumbers = recentSpins.map(s => s.number);
          xgboostPrediction = await getXGBoostPrediction(xgboostUrl, spinNumbers);

          // Auto-train every 10 spins if XGBoost is enabled - use ALL spins for better training
          // This ensures the model keeps learning as new spins are added
          if (stats.totalSpins % 10 === 0 && stats.totalSpins >= 10) {
            dbService.getAllSpins().then(allSpins => {
              if (allSpins.length >= 20) {
                trainXGBoostModel(xgboostUrl, allSpins).then(result => {
                  if (result.success) {
                    console.log(`[XGBoost] Auto-trained with ${allSpins.length} spins, accuracy: ${result.accuracy}`);
                  }
                }).catch(err =>
                  console.error('Auto-train XGBoost error:', err)
                );
              }
            }).catch(err =>
              console.error('Auto-train: Failed to fetch spins:', err)
            );
          }
        }

        return NextResponse.json({
          success: true,
          prediction: result.prediction,
          previousResult: result.previousResult
            ? { ...result.previousResult, previousNumber: number }
            : null,
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          score: result.stats.score,
          stats,
          dozenDistribution: dozenDist,
          recentWinRate: stats.winRate,
          history,
          metaInfo: result.prediction?.metaInfo || null,
          learningInsights: {
            totalPatterns: learningInsights.totalPatterns,
            totalMissPatterns: learningInsights.totalMissPatterns,
            preventionRules: learningInsights.preventionRules,
            confidenceAdjustment: learningInsights.confidenceAdjustment,
            dozenBlacklist: learningInsights.dozenBlacklist,
            dozenBoost: learningInsights.dozenBoost,
          },
          persistentStats: await dbService.getPersistentStats(),
          xgboostPrediction: xgboostPrediction ? {
            dozens: xgboostPrediction.predicted_dozens,
            confidence: xgboostPrediction.confidence,
            probabilities: xgboostPrediction.dozen_probabilities,
            modelVersion: xgboostPrediction.model_version,
          } : null,
          historicalSpinsLoaded: historyLoadCounts.get(sid) || 0,
        });
      }

      case 'addBulkSpins': {
        if (!Array.isArray(numbers) || numbers.length === 0) {
          return NextResponse.json({ error: 'Invalid numbers array.' }, { status: 400 });
        }

        let lastResult: Awaited<ReturnType<typeof engine.addSpin>> | null = null;

        for (const num of numbers) {
          if (typeof num === 'number' && num >= 0 && num <= 36) {
            const spinId = await dbService.saveSpin(num, getDozen(num), sid);
            const verificationResults = await dbService.verifyPendingPredictions(spinId, getDozen(num));
            const currentContext = getContextFromEngine(engine);
            for (const vr of verificationResults) {
              if (!vr.wasWin) {
                await dbService.recordMissPattern(
                  `${vr.patternType}:${vr.source}`,
                  getDozen(num),
                  vr.predictedDozens,
                  { entropy: currentContext.entropy, gapStatus: currentContext.gapStatus, streakStatus: currentContext.streakStatus, patternType: vr.patternType },
                  currentContext.recentSequence,
                  determineMissType(vr, currentContext),
                  computeMissSeverity(vr.confidence)
                );
              }
            }
            const result = engine.addSpin(num);
            lastResult = result;
            if (result.prediction?.combined?.dozens) {
              await dbService.savePrediction(spinId, result.prediction.combined.dozens, result.prediction.patternType || 'unknown', result.prediction.combined.confidence, result.prediction.combined.source || 'combined', 'combined');
            }
          }
        }

        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();
        const dozenDist = computeDozenDistribution(engine);

        const patternMemory = engine.getPatternMemory();
        if (patternMemory && patternMemory.length > 0) {
          await dbService.bulkSavePatternMemory(patternMemory);
        }

        // Auto-train XGBoost after bulk spin add if enabled
        const xgboostUrl2 = await getXGBoostServerUrl();
        const xgboostEnabled2 = await isXGBoostEnabled();
        if (xgboostEnabled2 && xgboostUrl2 && stats.totalSpins >= 10) {
          dbService.getAllSpins().then(allSpins => {
            if (allSpins.length >= 20) {
              trainXGBoostModel(xgboostUrl2, allSpins).then(result => {
                if (result.success) {
                  console.log(`[XGBoost] Auto-trained after bulk add with ${allSpins.length} spins`);
                }
              }).catch(err =>
                console.error('Auto-train after bulk error:', err)
              );
            }
          }).catch(err =>
            console.error('Auto-train bulk: Failed to fetch spins:', err)
          );
        }

        return NextResponse.json({
          success: true,
          prediction: lastResult?.prediction || null,
          previousResult: lastResult?.previousResult ? { ...lastResult.previousResult, previousNumber: numbers[numbers.length - 1] } : null,
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          score: lastResult?.stats.score ?? 0,
          stats,
          dozenDistribution: dozenDist,
          recentWinRate: stats.winRate,
          history: engine.getHistory(),
          metaInfo: lastResult?.prediction?.metaInfo || null,
          historicalSpinsLoaded: historyLoadCounts.get(sid) || 0,
          persistentStats: await dbService.getPersistentStats(),
        });
      }

      case 'undo': {
        engine.undo();
        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();
        return NextResponse.json({
          success: true,
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          stats,
          dozenDistribution: computeDozenDistribution(engine),
          history: engine.getHistory(),
          persistentStats: await dbService.getPersistentStats(),
        });
      }

      case 'clear': {
        engines.delete(sid);
        historyLoadCounts.delete(sid);
        const freshEngine = await getOrCreateEngine(sid);
        const freshStats = freshEngine.getStats();
        return NextResponse.json({
          success: true,
          spins: [],
          totalSpins: 0,
          stats: freshStats,
          dozenDistribution: { 0: 0, 1: 0, 2: 0, 3: 0 },
          history: [],
          historicalSpinsLoaded: historyLoadCounts.get(sid) || 0,
          persistentStats: await dbService.getPersistentStats(),
        });
      }

      case 'getLearningInsights': {
        const currentContext = getContextFromEngine(engine);
        const insights = await dbService.generateLearningInsights(currentContext);
        const topMisses = await dbService.getTopMissPatterns(10);
        const persistentStats = await dbService.getPersistentStats();

        return NextResponse.json({
          success: true,
          insights,
          topMissPatterns: topMisses,
          persistentStats,
        });
      }

      case 'getState': {
        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();
        const lastPred = engine.getCurrentPrediction();
        return NextResponse.json({
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          stats,
          prediction: lastPred,
          dozenDistribution: computeDozenDistribution(engine),
          recentWinRate: stats.winRate,
          history: engine.getHistory(),
          historicalSpinsLoaded: historyLoadCounts.get(sid) || 0,
          persistentStats: await dbService.getPersistentStats(),
        });
      }

      case 'loadHistory': {
        // Explicitly reload history from DB into the current engine,
        // replacing its in-memory state entirely
        const { replayedCount } = await reloadHistoryIntoEngine(sid);
        const reloadedEngine = engines.get(sid)!;
        const recentSpins = reloadedEngine.getRecentSpins(20);
        const stats = reloadedEngine.getStats();
        const lastPred = reloadedEngine.getCurrentPrediction();
        return NextResponse.json({
          success: true,
          replayedCount,
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          stats,
          prediction: lastPred,
          dozenDistribution: computeDozenDistribution(reloadedEngine),
          recentWinRate: stats.winRate,
          history: reloadedEngine.getHistory(),
          historicalSpinsLoaded: replayedCount,
          persistentStats: await dbService.getPersistentStats(),
        });
      }

      // =====================================================================
      // XGBoost & Settings Actions
      // =====================================================================

      case 'getSettings': {
        // Auto-detect XGBoost server URL if not set
        const serverUrl = await getXGBoostServerUrl();
        const enabled = await getSetting('xgboostEnabled');
        const modelVersion = await getSetting('modelVersion');

        // Check XGBoost service status
        let xgboostStatus = null;
        if (serverUrl) {
          xgboostStatus = await getXGBoostStatus(serverUrl);
        }

        return NextResponse.json({
          success: true,
          settings: {
            xgboostServerUrl: serverUrl || '',
            xgboostEnabled: enabled === 'true',
            modelVersion: modelVersion || 'none',
          },
          xgboostStatus,
        });
      }

      case 'saveSettings': {
        const { xgboostServerUrl, xgboostEnabled } = body;
        if (xgboostServerUrl !== undefined) {
          // Strip trailing slashes from URL
          const cleanUrl = String(xgboostServerUrl).replace(/\/+$/, '');
          await setSetting('xgboostServerUrl', cleanUrl);
        }
        if (xgboostEnabled !== undefined) {
          await setSetting('xgboostEnabled', String(xgboostEnabled));
        }

        // Verify connection if URL provided
        let connectionStatus = null;
        const url = xgboostServerUrl || await getSetting('xgboostServerUrl');
        if (url) {
          connectionStatus = await getXGBoostStatus(url);
        }

        return NextResponse.json({
          success: true,
          settings: {
            xgboostServerUrl: xgboostServerUrl || await getSetting('xgboostServerUrl') || '',
            xgboostEnabled: xgboostEnabled !== undefined ? xgboostEnabled : (await getSetting('xgboostEnabled')) === 'true',
          },
          connectionStatus,
        });
      }

      case 'testXGBoostConnection': {
        const testUrl = body.serverUrl || await getXGBoostServerUrl();
        if (!testUrl) {
          return NextResponse.json({
            success: false,
            error: 'No server URL configured',
          });
        }

        const status = await getXGBoostStatus(testUrl);
        return NextResponse.json({
          success: !!status,
          status,
          serverUrl: testUrl,
        });
      }

      case 'trainXGBoost': {
        let xgboostUrl = await getXGBoostServerUrl();
        
        // If no URL configured, try to auto-detect
        if (!xgboostUrl) {
          xgboostUrl = 'http://localhost:3030';
        }

        // Try to ensure XGBoost service is running before training
        await ensureXGBoostRunning();

        // Configurable training spin count: 0 = ALL spins, any number = that many recent spins
        const requestedSpins = body.trainingSpins; // undefined, 0, or a number
        let allSpins: { number: number; dozen: number; createdAt: Date }[];
        
        if (requestedSpins === 0 || requestedSpins === undefined || requestedSpins === null) {
          // Use ALL spins from database - NO LIMIT!
          allSpins = await dbService.getAllSpins();
        } else {
          // Use specific number of recent spins
          allSpins = await dbService.getRecentSpins(requestedSpins);
        }
        
        if (allSpins.length < 20) {
          return NextResponse.json({
            success: false,
            error: `Need at least 20 spins for training. Currently have ${allSpins.length}.`,
          });
        }

        const trainResult = await trainXGBoostModel(xgboostUrl, allSpins);

        // Save model version if successful
        if (trainResult.success) {
          await setSetting('modelVersion', `xgb_trained_${Date.now()}`);
          // Also save the URL if training succeeded
          await setSetting('xgboostServerUrl', xgboostUrl);
        }

        return NextResponse.json({
          success: trainResult.success,
          accuracy: trainResult.accuracy,
          error: trainResult.error,
          trainingSpins: allSpins.length,
        });
      }

      case 'getXGBoostPrediction': {
        const xgboostUrl = await getXGBoostServerUrl();
        const xgboostEnabledFlag = await isXGBoostEnabled();
        if (!xgboostUrl || !xgboostEnabledFlag) {
          return NextResponse.json({
            success: false,
            error: 'XGBoost not configured or not enabled',
          });
        }

        const recentSpinsList = engine.getRecentSpins(20).map(s => s.number);
        const xgbPred = await getXGBoostPrediction(xgboostUrl, recentSpinsList);

        return NextResponse.json({
          success: !!xgbPred,
          prediction: xgbPred,
        });
      }

      case 'analyzeMissesXGBoost': {
        const xgboostUrl = await getXGBoostServerUrl();
        if (!xgboostUrl) {
          return NextResponse.json({ success: false, error: 'XGBoost server URL not configured' });
        }

        const allSpins = await dbService.getAllSpins();
        // Get recent predictions from DB
        const recentPreds = await db.prediction.findMany({
          where: { wasWin: { not: null } },
          orderBy: { createdAt: 'desc' },
          take: 100,
        });

        const predictionsForAnalysis = recentPreds.map(p => ({
          predictedDozens: JSON.parse(p.predictedDozens),
          wasWin: p.wasWin,
          confidence: p.confidence,
          patternType: p.patternType,
          actualDozen: p.wasWin ? JSON.parse(p.predictedDozens)[0] : 0,
        }));

        const analysis = await analyzeMissesWithXGBoost(xgboostUrl, allSpins, predictionsForAnalysis);

        return NextResponse.json({
          success: !!analysis,
          analysis,
        });
      }

      default:
        return NextResponse.json({ error: 'Invalid action.' }, { status: 400 });
    }
  } catch (error) {
    console.error('Roulette API error:', error);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}

/** Determine the type of miss */
function determineMissType(
  vr: { confidence: number; predictedDozens: number[]; patternType: string },
  context: { entropy: number; streakStatus: string }
): string {
  if (vr.confidence > 0.7) return 'overconfident';
  if (context.entropy > 1.4) return 'noise';
  if (context.streakStatus === 'hot') return 'streak-break';
  if (vr.predictedDozens.length === 2) return 'wrong-dozen';
  return 'wrong-dozen';
}

/** Compute severity of a miss (0.0 - 1.0) */
function computeMissSeverity(confidence: number): number {
  return Math.min(1.0, confidence * 1.2);
}

export async function GET() {
  const persistentStats = await dbService.getPersistentStats();
  const xgboostUrl = await getXGBoostServerUrl();
  const xgboostEnabled = await isXGBoostEnabled();
  let xgboostStatus = null;
  if (xgboostUrl) {
    xgboostStatus = await getXGBoostStatus(xgboostUrl);
  }

  return NextResponse.json({
    status: 'ok',
    message: 'Roulette AI Prediction Engine v7.0 is running with DATABASE PERSISTENCE + XGBoost + AGGRESSIVE STREAK LEARNER + HISTORY LEARNING',
    version: '7.0',
    persistence: true,
    xgboost: {
      configured: !!xgboostUrl,
      enabled: xgboostEnabled,
      connected: !!xgboostStatus,
    },
    systems: [
      'BEEM Pattern', 'Two-Dozen Pattern', 'Same-Dozen Pattern', 'Deep4 Pattern',
      'Markov Chain (1st+2nd Order)', 'Bayesian Inference', 'Gap Analysis',
      'Streak Detection', 'Oscillation Detector', 'Chi-Square Test',
      'Meta-Learner', 'Ensemble Fusion', 'Entropy Filter',
      'Confidence Calibrator', 'Anomaly Detector', 'Noise Reducer',
      'EMA Weights', 'Decay Memory', 'Recovery Mode',
      '--- v5.0 ---',
      'Empirical Streak Breaker', 'Anti-Repetition Engine', 'Actual Frequency Follower',
      '--- v6.0 ---',
      'Context Miss Memory', 'Proactive Miss Avoidance', 'Database Learning Integration',
      '--- v7.0 ---',
      'Aggressive Miss History Learner', 'Streak Risk Assessment', 'Recovery Pair Memory',
      'Partial Win Reset (keeps streak memory)',
      '--- PERSISTENCE ---',
      'Database Persistence', 'Miss Pattern Prevention', 'Cross-Session Learning',
      'XGBoost AI Integration', 'Python ML Backend',
    ],
    persistentStats,
    xgboostStatus,
  });
}
