const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { getLiveQuota } = require('./src/quota_detector');
const { collectOpencodeSessions, generateOpencodeAnalytics, buildDemoOpencodeSessions } = require('./opencode_collector');

let statusBarItem;
let statsProvider;
let fullPanel;
let autoRefreshTimer;
let activeChildProcess = null;
let lastRange = { start: null, end: null };
let firedQuotaAlerts = {};
let lastDataSources = ['antigravity', 'opencode'];

/**
 * Warns once per threshold level when LIVE provider quota crosses it.
 * Estimates never trigger alerts; levels re-arm after usage drops 5 points.
 */
function maybeQuotaAlert(liveQuota) {
  const config = vscode.workspace.getConfiguration('agy-dashboard');
  if (!config.get('quotaAlerts', true)) return;
  const thresholds = (config.get('quotaAlertThresholds', [75, 90, 100]) || [])
    .filter((t) => typeof t === 'number' && t > 0 && t <= 100)
    .sort((a, b) => a - b);
  if (!liveQuota || !thresholds.length) return;
  const fleets = [
    { key: 'gemini', label: (liveQuota.gemini && liveQuota.gemini.label) || 'Gemini' },
    { key: 'claude', label: (liveQuota.claude && liveQuota.claude.label) || 'Claude' },
  ];
  for (const f of fleets) {
    const q = liveQuota[f.key];
    if (!q || typeof q.used_pct !== 'number') continue;
    let top = null;
    for (const t of thresholds) {
      const k = f.key + ':' + t;
      if (q.used_pct >= t) {
        if (!firedQuotaAlerts[k]) {
          firedQuotaAlerts[k] = true;
          top = t;
        }
      } else if (q.used_pct < t - 5) {
        delete firedQuotaAlerts[k];
      }
    }
    if (top !== null) {
      vscode.window.showWarningMessage(
        `Antigravity quota: ${f.label} at ${q.used_pct}% used (crossed ${top}%; ${liveQuota.tier_name || 'current plan'}).`,
        'Open Dashboard'
      ).then((sel) => {
        if (sel === 'Open Dashboard') vscode.commands.executeCommand('agy-dashboard.openDashboard');
      });
    }
  }
}

function formatCompact(num) {
  if (num == null) return '0';
  if (num >= 1000000000) return (num / 1000000000).toFixed(1) + 'B';
  if (num >= 1000000) return (num / 1000000).toFixed(1) + 'M';
  if (num >= 1000) return (num / 1000).toFixed(1) + 'K';
  return num.toString();
}

function getLocalDateString(d = new Date()) {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Intelligent Python executable locator
 */
async function resolvePythonPath() {
  const config = vscode.workspace.getConfiguration('antigravity-stats');
  const configuredPath = config.get('pythonPath');
  if (configuredPath && configuredPath.trim() !== '') {
    return configuredPath.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  }

  // Check VS Code Microsoft Python extension API
  try {
    const pyExt = vscode.extensions.getExtension('ms-python.python');
    if (pyExt) {
      if (!pyExt.isActive) await pyExt.activate();
      const api = pyExt.exports;
      if (api && api.environments) {
        const envPath = api.environments.getActiveEnvironmentPath();
        const resolved = await api.environments.resolveEnvironment(envPath);
        if (resolved && resolved.executable && resolved.executable.uri) {
          return resolved.executable.uri.fsPath;
        }
      }
    }
  } catch (e) {
    // Ignore and fallback
  }

  // Check virtualenvs
  if (process.env.VIRTUAL_ENV) {
    const venvPy = process.platform === 'win32'
      ? path.join(process.env.VIRTUAL_ENV, 'Scripts', 'python.exe')
      : path.join(process.env.VIRTUAL_ENV, 'bin', 'python');
    if (fs.existsSync(venvPy)) return venvPy;
  }

  // Check workspace .venv
  const folders = vscode.workspace.workspaceFolders;
  if (folders) {
    for (const folder of folders) {
      const venvPy = process.platform === 'win32'
        ? path.join(folder.uri.fsPath, '.venv', 'Scripts', 'python.exe')
        : path.join(folder.uri.fsPath, '.venv', 'bin', 'python');
      if (fs.existsSync(venvPy)) return venvPy;
    }
  }

  // Default platform candidates — on Windows, try specific install locations first
  if (process.platform === 'win32') {
    const userProfile = process.env.USERPROFILE || process.env.HOMEDRIVE + process.env.HOMEPATH || 'C:\\Users\\Default';
    const winCandidates = [
      path.join(userProfile, 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'python.exe'),
      path.join(userProfile, 'AppData', 'Local', 'Programs', 'Python', 'Python311', 'python.exe'),
      path.join(userProfile, 'AppData', 'Local', 'Programs', 'Python', 'Python310', 'python.exe'),
      path.join(userProfile, 'AppData', 'Local', 'Programs', 'Python', 'Python39', 'python.exe'),
      'C:\\Python312\\python.exe',
      'C:\\Python311\\python.exe',
      'C:\\Python310\\python.exe',
    ];
    for (const candidate of winCandidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

async function fetchOpencodeData(args = []) {
  const config = vscode.workspace.getConfiguration('agy-dashboard');
  const demoMode = config.get('demoMode', false);
  const dbPath = config.get('opencodeDbPath', '');
  
  if (dbPath) {
    process.env.OPENCODE_DB = dbPath;
  }
  
  try {
    let sessions;
    if (demoMode || args.includes('--demo')) {
      sessions = buildDemoOpencodeSessions();
    } else {
      sessions = collectOpencodeSessions(args.includes('--force'));
    }
    
    const start = args.includes('--start') ? args[args.indexOf('--start') + 1] : null;
    const end = args.includes('--end') ? args[args.indexOf('--end') + 1] : null;
    
    return generateOpencodeAnalytics(sessions, start, end);
  } catch (err) {
    throw new Error(`OpenCode collector error: ${err.message}`);
  }
}

/**
 * Executes python collector with candidate fallback and timeout
 */
function runCollector(pythonBin, args) {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(__dirname, 'collector.py');
    const cmdArgs = [scriptPath, '--json', ...args];

    const child = execFile(
      pythonBin,
      cmdArgs,
      { maxBuffer: 15 * 1024 * 1024, timeout: 30000 },
      (error, stdout, stderr) => {
        if (activeChildProcess === child) activeChildProcess = null;
        if (error) {
          error.stderr = stderr;
          return reject(error);
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve(parsed);
        } catch (e) {
          reject(new Error(`Failed to parse collector JSON output: ${e.message}`));
        }
      }
    );
    activeChildProcess = child;
  });
}

async function fetchStatsData(args = []) {
  const config = vscode.workspace.getConfiguration('agy-dashboard');
  const dataSources = config.get('dataSources', ['antigravity', 'opencode']);
  lastDataSources = dataSources;
  
  const antigravityArgs = [...args];
  const opencodeArgs = [...args];
  
  const demoMode = config.get('demoMode', false);
  if (demoMode && !args.includes('--demo')) {
    antigravityArgs.push('--demo');
    opencodeArgs.push('--demo');
  }
  
  const [agData, ocData] = await Promise.allSettled([
    dataSources.includes('antigravity') ? fetchAntigravityData(antigravityArgs) : Promise.resolve(null),
    dataSources.includes('opencode') ? fetchOpencodeData(opencodeArgs) : Promise.resolve(null)
  ]);
  
  const results = [];
  if (agData.status === 'fulfilled' && agData.value) results.push({ source: 'antigravity', data: agData.value });
  if (ocData.status === 'fulfilled' && ocData.value) results.push({ source: 'opencode', data: ocData.value });
  
  if (results.length === 0) {
    return getEmptyAnalytics();
  }
  
  if (results.length === 1) {
    const result = results[0].data;
    result.dataSources = [results[0].source];
    return result;
  }
  
  return mergeAnalytics(results);
}

async function fetchAntigravityData(args = []) {
  let pythonBin = await resolvePythonPath();
  
  try {
    const demoData = await runCollector(pythonBin, args);
    if (args.includes('--demo')) demoData.is_demo = true;
    return demoData;
  } catch (err) {
    if (err.code === 'ENOENT') {
      const fallbackBins = process.platform === 'win32'
        ? ['py', 'python', 'python3']
        : ['python3', 'python', '/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3'];

      for (const fallback of fallbackBins) {
        if (fallback === pythonBin) continue;
        try {
          const demoFallback = await runCollector(fallback, args);
          if (args.includes('--demo')) demoFallback.is_demo = true;
          return demoFallback;
        } catch (e) {
          if (e.code !== 'ENOENT') {
            throw new Error(`Collector execution failed (${fallback}): ${e.stderr || e.message}`);
          }
        }
      }
      throw new Error(`Python interpreter not found. Please set "agy-dashboard.pythonPath" in settings.`);
    }
    throw new Error(`Antigravity collector error: ${err.stderr || err.message}`);
  }
}

function getEmptyAnalytics() {
  return {
    time_range: { start: "", end: "" },
    summary: { total_tokens: 0, total_input_tokens: 0, total_cached_tokens: 0, total_output_tokens: 0, total_thinking_tokens: 0, total_sessions: 0, total_turns: 0, cache_hit_rate_pct: 0, total_tool_calls: 0, total_tool_errors: 0, tool_success_rate_pct: 100, total_cost: 0 },
    costs: { est_spend: 0, cost_without_cache: 0, dollars_saved: 0, savings_pct: 0 },
    streaks: { active_days: 0, current_streak: 0, longest_streak: 0 },
    quota: { rolling_window_hours: 5, window_tokens: 0, window_turns: 0, window_sessions: 0, seconds_to_reset: 18000, reset_countdown: "5h", is_active: false, is_recent: false, active_model: "Unknown", status: "No Data" },
    hourly: Array.from({length: 24}, (_, h) => ({ hour: h, sessions: 0, turns: 0, tokens: 0 })),
    daily: [], all_daily: [], models: {}, models_list: [], surfaces: {}, projects: [], top_tools: [], recent_sessions: [], dataSources: []
  };
}

function mergeAnalytics(results) {
  const merged = getEmptyAnalytics();
  merged.dataSources = results.map(r => r.source);
  
  for (const { source, data } of results) {
    const prefix = source === 'antigravity' ? 'ag' : 'oc';
    
    // Merge summary
    merged.summary.total_tokens += data.summary.total_tokens || 0;
    merged.summary.total_input_tokens += data.summary.total_input_tokens || 0;
    merged.summary.total_cached_tokens += data.summary.total_cached_tokens || 0;
    merged.summary.total_output_tokens += data.summary.total_output_tokens || 0;
    merged.summary.total_thinking_tokens += data.summary.total_thinking_tokens || 0;
    merged.summary.total_sessions += data.summary.total_sessions || 0;
    merged.summary.total_turns += data.summary.total_turns || 0;
    merged.summary.total_tool_calls += data.summary.total_tool_calls || 0;
    merged.summary.total_tool_errors += data.summary.total_tool_errors || 0;
    merged.summary.total_cost += data.summary.total_cost || 0;
    
    // Merge costs
    merged.costs.est_spend += data.costs.est_spend || 0;
    merged.costs.cost_without_cache += data.costs.cost_without_cache || 0;
    merged.costs.dollars_saved += data.costs.dollars_saved || 0;
    
    // Merge streaks (take max)
    merged.streaks.active_days = Math.max(merged.streaks.active_days, data.streaks.active_days || 0);
    merged.streaks.current_streak = Math.max(merged.streaks.current_streak, data.streaks.current_streak || 0);
    merged.streaks.longest_streak = Math.max(merged.streaks.longest_streak, data.streaks.longest_streak || 0);
    
    // Merge daily (by date)
    for (const day of data.daily || []) {
      const existing = merged.daily.find(d => d.date === day.date);
      if (existing) {
        existing.input += day.input || 0;
        existing.cached += day.cached || 0;
        existing.output += day.output || 0;
        existing.thinking += day.thinking || 0;
        existing.total += day.total || 0;
        existing.sessions += day.sessions || 0;
        existing.turns += day.turns || 0;
        existing.cost = (existing.cost || 0) + (day.cost || 0);
      } else {
        merged.daily.push({ ...day, cost: day.cost || 0 });
      }
    }
    
    // Merge all_daily
    for (const day of data.all_daily || []) {
      const existing = merged.all_daily.find(d => d.date === day.date);
      if (existing) {
        existing.input += day.input || 0;
        existing.cached += day.cached || 0;
        existing.output += day.output || 0;
        existing.thinking += day.thinking || 0;
        existing.total += day.total || 0;
        existing.sessions += day.sessions || 0;
        existing.turns += day.turns || 0;
      } else {
        merged.all_daily.push({ ...day });
      }
    }
    
    // Merge models
    for (const model of data.models_list || []) {
      const existing = merged.models_list.find(m => m.name === model.name);
      if (existing) {
        existing.total += model.total || 0;
        existing.input += model.input || 0;
        existing.cached += model.cached || 0;
        existing.output += model.output || 0;
        existing.thinking += model.thinking || 0;
        existing.sessions += model.sessions || 0;
        existing.cost = (existing.cost || 0) + (model.cost || 0);
      } else {
        merged.models_list.push({ ...model });
      }
    }
    
    // Merge surfaces
    for (const [surf, vals] of Object.entries(data.surfaces || {})) {
      const key = `${source}:${surf}`;
      merged.surfaces[key] = { ...vals };
    }
    
    // Merge projects
    for (const proj of data.projects || []) {
      const existing = merged.projects.find(p => p.name === proj.name);
      if (existing) {
        existing.input += proj.input || 0;
        existing.cached += proj.cached || 0;
        existing.output += proj.output || 0;
        existing.thinking += proj.thinking || 0;
        existing.total += proj.total || 0;
        existing.sessions += proj.sessions || 0;
        existing.turns += proj.turns || 0;
        existing.cost = (existing.cost || 0) + (proj.cost || 0);
      } else {
        merged.projects.push({ ...proj });
      }
    }
    
    // Merge recent sessions (add source tag)
    for (const session of data.recent_sessions || []) {
      merged.recent_sessions.push({ ...session, source });
    }
    
    // Merge hourly
    for (let h = 0; h < 24; h++) {
      const day = data.hourly?.[h];
      if (day) {
        merged.hourly[h].sessions += day.sessions || 0;
        merged.hourly[h].turns += day.turns || 0;
        merged.hourly[h].tokens += day.tokens || 0;
      }
    }
    
    // Merge top_tools
    for (const tool of data.top_tools || []) {
      const existing = merged.top_tools.find(t => t.name === tool.name);
      if (existing) {
        existing.count += tool.count || 0;
      } else {
        merged.top_tools.push({ ...tool });
      }
    }
  }
  
  // Sort merged arrays
  merged.daily.sort((a, b) => a.date.localeCompare(b.date));
  merged.all_daily.sort((a, b) => a.date.localeCompare(b.date));
  merged.models_list.sort((a, b) => b.total - a.total);
  merged.projects.sort((a, b) => b.total - a.total);
  merged.recent_sessions.sort((a, b) => b.created_at.localeCompare(a.created_at));
  merged.recent_sessions = merged.recent_sessions.slice(0, 50);
  merged.top_tools.sort((a, b) => b.count - a.count);
  merged.top_tools = merged.top_tools.slice(0, 15);
  
  // Recalculate cache hit rate
  const totalPrompt = merged.summary.total_input_tokens + merged.summary.total_cached_tokens;
  merged.summary.cache_hit_rate_pct = totalPrompt > 0 ? round((merged.summary.total_cached_tokens / totalPrompt) * 100, 1) : 0;
  
  // Recalculate savings
  if (merged.costs.cost_without_cache > 0) {
    merged.costs.savings_pct = round((merged.costs.dollars_saved / merged.costs.cost_without_cache) * 100, 1);
  }
  
  // Update quota (use Antigravity's live quota if available, otherwise combine)
  const agQuota = results.find(r => r.source === 'antigravity')?.data?.quota;
  const ocQuota = results.find(r => r.source === 'opencode')?.data?.quota;
  
  if (agQuota && agQuota.is_live) {
    merged.quota = { ...agQuota };
  } else if (agQuota || ocQuota) {
    merged.quota = {
      rolling_window_hours: 5,
      window_tokens: (agQuota?.window_tokens || 0) + (ocQuota?.window_tokens || 0),
      window_turns: (agQuota?.window_turns || 0) + (ocQuota?.window_turns || 0),
      window_sessions: (agQuota?.window_sessions || 0) + (ocQuota?.window_sessions || 0),
      seconds_to_reset: Math.min(agQuota?.seconds_to_reset || 18000, ocQuota?.seconds_to_reset || 18000),
      reset_countdown: agQuota?.reset_countdown || ocQuota?.reset_countdown || "5h",
      is_active: (agQuota?.is_active || false) || (ocQuota?.is_active || false),
      is_recent: (agQuota?.is_recent || false) || (ocQuota?.is_recent || false),
      active_model: agQuota?.active_model || ocQuota?.active_model || "Unknown",
      status: "Combined"
    };
  }
  
  return merged;
}

function round(num, dec) {
  const factor = Math.pow(10, dec);
  return Math.round(num * factor) / factor;
}

async function updateStatusBar() {
  if (!statusBarItem) return;
  try {
    const today = getLocalDateString();
    const data = await fetchStatsData(['--start', today, '--end', today]);
    const tokens = data.summary.total_tokens;
    if (data.summary.total_sessions === 0) {
      statusBarItem.text = `$(graph) AI: no data`;
      statusBarItem.tooltip = `No AI sessions found yet. Use Antigravity or OpenCode for a task, then Refresh. Click to open dashboard.`;
      statusBarItem.show();
      return;
    }
    const sources = data.dataSources?.join('+') || 'AI';
    statusBarItem.text = `$(graph) ${sources}: ${formatCompact(tokens)} today`;
    statusBarItem.tooltip = `AI Usage Today: ${tokens.toLocaleString()} tokens across ${data.summary.total_sessions} sessions (${data.summary.cache_hit_rate_pct}% cached). Click to open dashboard.`;
    statusBarItem.show();
  } catch (err) {
    statusBarItem.text = `$(graph) AI Stats`;
    statusBarItem.tooltip = `AI Stats error: ${err.message}`;
    statusBarItem.show();
  }
}

function getWebviewContent(webview, extensionUri) {
  const htmlPath = path.join(extensionUri.fsPath, 'src', 'ui', 'dashboard.html');
  let html = fs.readFileSync(htmlPath, 'utf8');

  const nonce = crypto.randomBytes(16).toString('base64');
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https: data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' 'unsafe-inline';">`;

  // Inject CSP and nonce
  html = html.replace('<head>', `<head>\n  ${cspMeta}`);
  html = html.replace(/<script>/g, `<script nonce="${nonce}">`);
  return html;
}

async function handleWebviewMessage(webview, message) {
  try {
    switch (message.command) {
      case 'init': {
        const config = vscode.workspace.getConfiguration('agy-dashboard');
        const defaultRange = config.get('defaultRange', 'today');
        const args = [];
        const start = message.start !== undefined ? message.start : (defaultRange === 'today' ? getLocalDateString() : null);
        const end = message.end !== undefined ? message.end : (defaultRange === 'today' ? getLocalDateString() : null);
        if (start) args.push('--start', start);
        if (end) args.push('--end', end);
        lastRange = { start: start || null, end: end || null };
        const [data, liveQuota] = await Promise.all([
          fetchStatsData(args),
          getLiveQuota().catch(() => null)
        ]);
        if (liveQuota) data.live_quota = liveQuota;
        maybeQuotaAlert(liveQuota);
        data.dataSources = lastDataSources;
        webview.postMessage({ command: 'loadStats', data, defaultRange, dataSources: lastDataSources });
        updateStatusBar();
        break;
      }
      case 'refresh':
      case 'fetchStats': {
        const args = [];
        if (message.start) args.push('--start', message.start);
        if (message.end) args.push('--end', message.end);
        if (message.sources) {
          // Handle source filtering by temporarily overriding config
        }
        lastRange = { start: message.start || null, end: message.end || null };
        const [data, liveQuota] = await Promise.all([
          fetchStatsData(args),
          getLiveQuota(message.command === 'refresh').catch(() => null)
        ]);
        if (liveQuota) data.live_quota = liveQuota;
        maybeQuotaAlert(liveQuota);
        data.dataSources = lastDataSources;
        webview.postMessage({ command: 'loadStats', data, dataSources: lastDataSources });
        updateStatusBar();
        break;
      }
      case 'filterSources': {
        const args = [];
        if (message.start) args.push('--start', message.start);
        if (message.end) args.push('--end', message.end);
        lastRange = { start: message.start || null, end: message.end || null };
        // Temporarily override dataSources for this fetch
        const originalSources = lastDataSources;
        const config = vscode.workspace.getConfiguration('agy-dashboard');
        await config.update('dataSources', message.sources, vscode.ConfigurationTarget.Workspace);
        const [data, liveQuota] = await Promise.all([
          fetchStatsData(args),
          getLiveQuota(message.command === 'refresh').catch(() => null)
        ]);
        await config.update('dataSources', originalSources, vscode.ConfigurationTarget.Workspace);
        if (liveQuota) data.live_quota = liveQuota;
        maybeQuotaAlert(liveQuota);
        data.dataSources = message.sources;
        webview.postMessage({ command: 'loadStats', data, dataSources: message.sources });
        updateStatusBar();
        break;
      }
      case 'rebuild': {
        vscode.window.showInformationMessage('Rebuilding AI token cache from disk...');
        const [data, liveQuota] = await Promise.all([
          fetchStatsData(['--force']),
          getLiveQuota(true).catch(() => null)
        ]);
        if (liveQuota) data.live_quota = liveQuota;
        maybeQuotaAlert(liveQuota);
        webview.postMessage({ command: 'loadStats', data });
        updateStatusBar();
        vscode.window.showInformationMessage('AI token cache rebuild complete.');
        break;
      }
      case 'openFullDashboard': {
        vscode.commands.executeCommand('agy-dashboard.openDashboard');
        break;
      }
      case 'exportJSON': {
        const doc = await vscode.workspace.openTextDocument({
          content: JSON.stringify(message.data, null, 2),
          language: 'json'
        });
        await vscode.window.showTextDocument(doc);
        break;
      }
      case 'exportCSV': {
        const sessions = (message.data && message.data.recent_sessions) ? message.data.recent_sessions : [];
        let csv = 'Date,Session ID,Project,Model,Turns,Duration (sec),Input Tokens,Cached Tokens,Output Tokens,Thinking Tokens,Total Tokens,Prompt Title\n';
        sessions.forEach(s => {
          const cleanTitle = (s.title || '').replace(/"/g, '""');
          csv += `"${s.date}","${s.convo_id}","${s.project || 'General'}","${s.model}","${s.turn_count}","${s.duration_sec}","${s.input_tokens}","${s.cached_tokens}","${s.output_tokens}","${s.thinking_tokens || 0}","${s.total_tokens}","${cleanTitle}"\n`;
        });
        const doc = await vscode.workspace.openTextDocument({
          content: csv,
          language: 'csv'
        });
        await vscode.window.showTextDocument(doc);
        break;
      }
      case 'copyToClipboard': {
        if (message.text) {
          await vscode.env.clipboard.writeText(message.text);
          if (message.toast) {
            vscode.window.showInformationMessage(message.toast);
          }
        }
        break;
      }
      case 'openFolder': {
        if (message.path) {
          const uri = vscode.Uri.file(message.path);
          vscode.commands.executeCommand('vscode.openFolder', uri, true);
        }
        break;
      }
    }
  } catch (err) {
    vscode.window.showErrorMessage(`Antigravity Stats: ${err.message}`);
    webview.postMessage({ command: 'error', message: err.message });
  }
}

// Sidebar panel shows a minimal redirect — clicking it opens the full editor tab dashboard
class AntigravityStatsViewProvider {
  constructor(extensionUri) {
    this._extensionUri = extensionUri;
    this._view = null;
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = { enableScripts: true };

    // Sidebar shows a clean redirect prompt. All content lives in the full editor tab.
    webviewView.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #0c0d10;
    color: #8e8e93;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 12px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    height: 100vh;
    gap: 14px;
    text-align: center;
    padding: 20px;
  }
  .open-btn {
    background: #14151a;
    color: #f4f4f5;
    border: 1px solid #24262d;
    padding: 8px 18px;
    border-radius: 6px;
    cursor: pointer;
    font-size: 12px;
    font-weight: 600;
    transition: background 0.1s;
  }
  .open-btn:hover { background: #1a1b21; border-color: #2d3039; }
  .label { font-size: 11px; color: #636366; }
</style>
</head>
<body>
  <button class="open-btn" onclick="open()">Open Dashboard</button>
  <span class="label">Opens in full editor tab</span>
  <script>
    const vscode = acquireVsCodeApi();
    function open() { vscode.postMessage({ command: 'openFullDashboard' }); }
  </script>
</body>
</html>`;

    // Auto-open the full panel when the sidebar view is first revealed
    vscode.commands.executeCommand('agy-dashboard.openDashboard');

    webviewView.webview.onDidReceiveMessage(async (message) => {
      if (message.command === 'openFullDashboard') {
        vscode.commands.executeCommand('agy-dashboard.openDashboard');
      }
    });
  }

  async refresh(start = lastRange.start, end = lastRange.end) {
    // Refresh is handled by the full panel; push to it if open
    if (fullPanel) {
      const args = [];
      if (start) args.push('--start', start);
      if (end) args.push('--end', end);
      try {
        const [data, liveQuota] = await Promise.all([
          fetchStatsData(args),
          getLiveQuota(true).catch(() => null)
        ]);
        if (liveQuota) data.live_quota = liveQuota;
        maybeQuotaAlert(liveQuota);
        fullPanel.webview.postMessage({ command: 'loadStats', data });
        updateStatusBar();
      } catch (err) {
        if (fullPanel) fullPanel.webview.postMessage({ command: 'error', message: err.message });
      }
    }
  }

  pushStats(data) {
    if (fullPanel) {
      fullPanel.webview.postMessage({ command: 'loadStats', data });
      updateStatusBar();
    }
  }
}

function setupAutoRefresh(context) {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  const config = vscode.workspace.getConfiguration('agy-dashboard');
  const showBar = config.get('showStatusBar', true);
  const minutes = Math.max(1, config.get('autoRefreshMinutes', 3));

  if (showBar) {
    if (!statusBarItem) {
      statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
      statusBarItem.command = 'agy-dashboard.openDashboard';
      context.subscriptions.push(statusBarItem);
    }
    updateStatusBar();
    autoRefreshTimer = setInterval(() => {
      updateStatusBar();
    }, minutes * 60 * 1000);
  } else if (statusBarItem) {
    statusBarItem.hide();
  }
}

function activate(context) {
  // 1. Register Sidebar Webview
  statsProvider = new AntigravityStatsViewProvider(context.extensionUri);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('agy-dashboard-view', statsProvider)
  );

  // 2. Register Full Screen Dashboard command
  context.subscriptions.push(
    vscode.commands.registerCommand('agy-dashboard.openDashboard', () => {
      if (fullPanel) {
        fullPanel.reveal(vscode.ViewColumn.One);
        return;
      }

      fullPanel = vscode.window.createWebviewPanel(
        'agyDashboardFull',
        'Dashboard / AI Usage',
        vscode.ViewColumn.One,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [context.extensionUri]
        }
      );

      fullPanel.webview.html = getWebviewContent(fullPanel.webview, context.extensionUri);

      fullPanel.webview.onDidReceiveMessage(async (message) => {
        await handleWebviewMessage(fullPanel.webview, message);
      });

      fullPanel.onDidDispose(() => {
        fullPanel = null;
      }, null, context.subscriptions);
    })
  );

  // 3. Register Refresh Command
  context.subscriptions.push(
    vscode.commands.registerCommand('agy-dashboard.refresh', () => {
      if (statsProvider) statsProvider.refresh();
      vscode.window.showInformationMessage('AI Stats refreshed.');
    })
  );

  // 4. Register Rebuild Cache Command
  context.subscriptions.push(
    vscode.commands.registerCommand('agy-dashboard.rebuildCache', async () => {
      const progressOptions = { location: vscode.ProgressLocation.Notification, title: 'Rebuilding AI stats...', cancellable: false };
      vscode.window.withProgress(progressOptions, async () => {
        try {
          const rebuildData = await fetchStatsData(['--force']);
          if (statsProvider) statsProvider.pushStats(rebuildData);
          vscode.window.showInformationMessage('AI Stats: cache rebuild complete.');
        } catch (err) {
          if (statusBarItem) {
            statusBarItem.tooltip = `AI Stats rebuild failed: ${err.message}. Click to open dashboard.`;
          }
          vscode.window.showWarningMessage(`AI Stats: rebuild issue — ${err.message.slice(0, 120)}`);
        }
      });
    })
  );

  // 5. Register Export Command
  context.subscriptions.push(
    vscode.commands.registerCommand('agy-dashboard.exportReport', async () => {
      const data = await fetchStatsData();
      const doc = await vscode.workspace.openTextDocument({
        content: JSON.stringify(data, null, 2),
        language: 'json'
      });
      await vscode.window.showTextDocument(doc);
    })
  );

  // 6. Config change listener
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('agy-dashboard')) {
        firedQuotaAlerts = {};
        setupAutoRefresh(context);
      }
    })
  );

  // 7. Initialize status bar & timer
  setupAutoRefresh(context);
}

function deactivate() {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  if (activeChildProcess) {
    try { activeChildProcess.kill(); } catch (e) {}
    activeChildProcess = null;
  }
  if (statusBarItem) {
    statusBarItem.dispose();
  }
  if (fullPanel) {
    fullPanel.dispose();
    fullPanel = null;
  }
}

module.exports = {
  activate,
  deactivate
};
