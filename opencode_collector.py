"""
OpenCode Usage Collector - Reads token usage from OpenCode's local SQLite database.
"""

import sys
import os
import json
import sqlite3
import glob
from pathlib import Path
from datetime import datetime, timedelta
from collections import defaultdict, Counter
from contextlib import closing

def get_opencode_db_path():
    """Resolve OpenCode database path following OpenCode's resolution logic."""
    # 1. Check OPENCODE_DB environment variable
    env_db = os.environ.get('OPENCODE_DB')
    if env_db:
        if env_db == ':memory:':
            return None
        p = Path(env_db)
        if not p.is_absolute():
            xdg = os.environ.get('XDG_DATA_HOME', os.path.expanduser('~/.local/share'))
            p = Path(xdg) / 'opencode' / env_db
        if p.exists():
            return str(p)
    
    # 2. Platform-specific defaults
    if sys.platform == 'win32':
        # Windows: %APPDATA%/opencode/opencode.db or %LOCALAPPDATA%/opencode/opencode.db
        for base in [os.environ.get('APPDATA'), os.environ.get('LOCALAPPDATA')]:
            if base:
                p = Path(base) / 'opencode' / 'opencode.db'
                if p.exists():
                    return str(p)
    elif sys.platform == 'darwin':
        # macOS: ~/Library/Application Support/opencode/opencode.db
        p = Path.home() / 'Library' / 'Application Support' / 'opencode' / 'opencode.db'
        if p.exists():
            return str(p)
    else:
        # Linux: ~/.local/share/opencode/opencode.db
        xdg = os.environ.get('XDG_DATA_HOME', os.path.expanduser('~/.local/share'))
        p = Path(xdg) / 'opencode' / 'opencode.db'
        if p.exists():
            return str(p)
    
    # 3. Fallback: check common locations
    fallbacks = [
        Path.home() / '.local' / 'share' / 'opencode' / 'opencode.db',
        Path.home() / '.opencode' / 'data.db',  # Legacy location
    ]
    for p in fallbacks:
        if p.exists():
            return str(p)
    
    return None

def open_readonly_db(db_path):
    """Open SQLite database in safe read-only mode."""
    db_uri = Path(os.path.abspath(db_path)).as_uri()
    uri = f"{db_uri}?mode=ro"
    try:
        con = sqlite3.connect(uri, uri=True, timeout=5.0)
        con.execute("PRAGMA busy_timeout = 3000;")
        con.execute("PRAGMA query_only = ON;")
        return con
    except sqlite3.OperationalError:
        imm_uri = f"{db_uri}?mode=ro&immutable=1"
        return sqlite3.connect(imm_uri, uri=True, timeout=2.0)

def normalize_model_name(raw):
    """Map raw model identifiers to clean display names."""
    if not raw:
        return "Unknown Model"
    r = raw.lower().strip()
    
    # Claude models
    if 'claude-sonnet-4' in r or 'sonnet-4' in r:
        return 'Claude Sonnet 4'
    if 'claude-opus-4' in r or 'opus-4' in r:
        return 'Claude Opus 4'
    if 'claude-haiku-4' in r or 'haiku-4' in r:
        return 'Claude Haiku 4'
    if 'claude-3.5-sonnet' in r or 'sonnet-3.5' in r:
        return 'Claude 3.5 Sonnet'
    if 'claude-3-opus' in r or 'opus-3' in r:
        return 'Claude 3 Opus'
    if 'claude-3-haiku' in r or 'haiku-3' in r:
        return 'Claude 3 Haiku'
    if 'claude' in r and 'sonnet' in r:
        return 'Claude Sonnet'
    if 'claude' in r and 'opus' in r:
        return 'Claude Opus'
    if 'claude' in r:
        return 'Claude'
    
    # Gemini models
    if 'gemini-2.5-pro' in r:
        return 'Gemini 2.5 Pro'
    if 'gemini-2.5-flash' in r:
        return 'Gemini 2.5 Flash'
    if 'gemini-2.0-flash' in r:
        return 'Gemini 2.0 Flash'
    if 'gemini-1.5-pro' in r:
        return 'Gemini 1.5 Pro'
    if 'gemini-1.5-flash' in r:
        return 'Gemini 1.5 Flash'
    if 'gemini' in r and 'pro' in r:
        return 'Gemini Pro'
    if 'gemini' in r and 'flash' in r:
        return 'Gemini Flash'
    if 'gemini' in r:
        return 'Gemini'
    
    # OpenAI models
    if 'gpt-5' in r:
        return 'GPT-5'
    if 'gpt-4o' in r or 'gpt-4.5' in r:
        return 'GPT-4o'
    if 'gpt-4' in r and 'turbo' in r:
        return 'GPT-4 Turbo'
    if 'gpt-4' in r:
        return 'GPT-4'
    if 'gpt-3.5' in r:
        return 'GPT-3.5'
    if 'o1' in r or 'o3' in r:
        return 'OpenAI Reasoning'
    
    # Local models (Ollama, LM Studio, etc.)
    if 'llama' in r:
        return 'Llama'
    if 'mistral' in r:
        return 'Mistral'
    if 'qwen' in r:
        return 'Qwen'
    if 'deepseek' in r:
        return 'DeepSeek'
    
    return raw

def parse_session_row(row):
    """Parse a session row from the session table."""
    cols = [
        'id', 'project_id', 'parent_id', 'slug', 'directory', 'title', 'version',
        'share_url', 'summary_additions', 'summary_deletions', 'summary_files',
        'summary_diffs', 'revert', 'permission', 'time_created', 'time_updated',
        'time_compacting', 'time_archived', 'workspace_id', 'path', 'agent', 'model',
        'cost', 'tokens_input', 'tokens_output', 'tokens_reasoning',
        'tokens_cache_read', 'tokens_cache_write'
    ]
    return dict(zip(cols, row))

def parse_message_data(data_json):
    """Parse message.data JSON for token info."""
    try:
        data = json.loads(data_json)
        return data
    except:
        return {}

def get_project_name(project_id, db_path):
    """Get project name from project table."""
    try:
        with closing(open_readonly_db(db_path)) as con:
            cur = con.cursor()
            row = cur.execute('SELECT name FROM project WHERE id = ?', (project_id,)).fetchone()
            return row[0] if row else "General"
    except:
        return "General"

def collect_opencode_sessions(force=False):
    """Collect all OpenCode sessions from the database."""
    db_path = get_opencode_db_path()
    if not db_path:
        return {}
    
    sessions = {}
    
    try:
        with closing(open_readonly_db(db_path)) as con:
            cur = con.cursor()
            
            # Get all sessions (non-archived)
            session_rows = cur.execute('''
                SELECT * FROM session 
                WHERE time_archived IS NULL
                ORDER BY time_created DESC
            ''').fetchall()
            
            for row in session_rows:
                s = parse_session_row(row)
                session_id = s['id']
                
                # Get model name from session.model (JSON)
                model_name = "Unknown"
                try:
                    if s['model']:
                        model_data = json.loads(s['model'])
                        model_name = normalize_model_name(model_data.get('modelID') or model_data.get('id') or '')
                except:
                    pass
                
                # Get project name
                project_name = get_project_name(s['project_id'], db_path) if s['project_id'] else "General"
                
                # Get messages for this session to extract per-turn details
                messages = cur.execute('''
                    SELECT id, time_created, data FROM message 
                    WHERE session_id = ? 
                    ORDER BY time_created ASC
                ''', (session_id,)).fetchall()
                
                # Aggregate token counts from messages (more accurate than session totals)
                total_input = 0
                total_output = 0
                total_reasoning = 0
                total_cache_read = 0
                total_cache_write = 0
                turn_count = 0
                models_used = []
                
                for msg_id, msg_time, msg_data in messages:
                    data = parse_message_data(msg_data)
                    if data.get('role') == 'assistant':
                        turn_count += 1
                        tokens = data.get('tokens', {})
                        if tokens:
                            total_input += tokens.get('input', 0)
                            total_output += tokens.get('output', 0)
                            total_reasoning += tokens.get('reasoning', 0)
                            total_cache_read += tokens.get('cacheRead', 0)
                            total_cache_write += tokens.get('cacheWrite', 0)
                        
                        model_id = data.get('modelID', '')
                        if model_id:
                            models_used.append(normalize_model_name(model_id))
                
                # Fallback to session-level totals if no message tokens
                if turn_count == 0:
                    total_input = s['tokens_input'] or 0
                    total_output = s['tokens_output'] or 0
                    total_reasoning = s['tokens_reasoning'] or 0
                    total_cache_read = s['tokens_cache_read'] or 0
                    total_cache_write = s['tokens_cache_write'] or 0
                    turn_count = 1
                
                # Determine primary model
                primary_model = Counter(models_used).most_common(1)[0][0] if models_used else model_name
                
                # Calculate timestamps
                created_ts = s['time_created'] / 1000 if s['time_created'] else 0
                updated_ts = s['time_updated'] / 1000 if s['time_updated'] else created_ts
                
                # Use updated time as "last active" for date assignment
                last_active_ts = max(created_ts, updated_ts)
                
                sessions[session_id] = {
                    "convo_id": session_id,
                    "mtime": last_active_ts,
                    "surface": "OpenCode",
                    "created_at": datetime.fromtimestamp(created_ts).strftime('%Y-%m-%d %H:%M:%S') if created_ts else "",
                    "date": datetime.fromtimestamp(last_active_ts).strftime('%Y-%m-%d') if last_active_ts else "",
                    "duration_sec": max(0, int(updated_ts - created_ts)),
                    "model": primary_model,
                    "project": project_name,
                    "workspace_path": s['directory'] or "",
                    "title": s['title'] or f"Session {session_id[:8]}",
                    "turn_count": turn_count,
                    "input_tokens": total_input,
                    "cached_tokens": total_cache_read,
                    "output_tokens": total_output,
                    "thinking_tokens": total_reasoning,
                    "total_tokens": total_input + total_cache_read + total_output,
                    "tool_counts": {},  # Would need to parse part table for this
                    "tool_errors": 0,
                    "cost": s['cost'] or 0,
                    "source": "opencode"
                }
                
    except Exception as e:
        sys.stderr.write(f"Error reading OpenCode database: {e}\n")
        return {}
    
    return sessions

def generate_opencode_analytics(sessions, start_date=None, end_date=None):
    """Generate analytics from OpenCode sessions (compatible with Antigravity format)."""
    filtered_sessions = []
    
    for s in sessions.values():
        s_date = s.get("date")
        if not s_date:
            continue
        if start_date and s_date < start_date:
            continue
        if end_date and s_date > end_date:
            continue
        filtered_sessions.append(s)
    
    total_input = sum(s.get("input_tokens", 0) for s in filtered_sessions)
    total_cached = sum(s.get("cached_tokens", 0) for s in filtered_sessions)
    total_output = sum(s.get("output_tokens", 0) for s in filtered_sessions)
    total_thinking = sum(s.get("thinking_tokens", 0) for s in filtered_sessions)
    total_tokens = total_input + total_cached + total_output
    total_turns = sum(s.get("turn_count", 0) for s in filtered_sessions)
    total_cost = sum(s.get("cost", 0) for s in filtered_sessions)
    
    # Daily aggregation
    daily = defaultdict(lambda: {"input": 0, "cached": 0, "output": 0, "thinking": 0, "total": 0, "sessions": 0, "turns": 0, "cost": 0})
    for s in filtered_sessions:
        d = s["date"]
        daily[d]["input"] += s.get("input_tokens", 0)
        daily[d]["cached"] += s.get("cached_tokens", 0)
        daily[d]["output"] += s.get("output_tokens", 0)
        daily[d]["thinking"] += s.get("thinking_tokens", 0)
        daily[d]["total"] += s.get("total_tokens", 0)
        daily[d]["sessions"] += 1
        daily[d]["turns"] += s.get("turn_count", 0)
        daily[d]["cost"] += s.get("cost", 0)
    
    # Hourly distribution
    hourly = [{"hour": h, "sessions": 0, "turns": 0, "tokens": 0} for h in range(24)]
    for s in filtered_sessions:
        created_at = s.get("created_at", "")
        if created_at and len(created_at) >= 13:
            try:
                hr = int(created_at[11:13])
                if 0 <= hr < 24:
                    hourly[hr]["sessions"] += 1
                    hourly[hr]["turns"] += s.get("turn_count", 0)
                    hourly[hr]["tokens"] += s.get("total_tokens", 0)
            except:
                pass
    
    # Model breakdown
    models = defaultdict(lambda: {"input": 0, "cached": 0, "output": 0, "thinking": 0, "total": 0, "sessions": 0, "cost": 0})
    for s in filtered_sessions:
        m = s.get("model", "Unknown")
        models[m]["input"] += s.get("input_tokens", 0)
        models[m]["cached"] += s.get("cached_tokens", 0)
        models[m]["output"] += s.get("output_tokens", 0)
        models[m]["thinking"] += s.get("thinking_tokens", 0)
        models[m]["total"] += s.get("total_tokens", 0)
        models[m]["sessions"] += 1
        models[m]["cost"] += s.get("cost", 0)
    
    models_list = sorted([
        {
            "name": k,
            "total": v["total"],
            "input": v["input"],
            "cached": v["cached"],
            "output": v["output"],
            "thinking": v["thinking"],
            "sessions": v["sessions"],
            "cost": round(v["cost"], 4),
            "share_pct": round((v["total"] / total_tokens * 100) if total_tokens > 0 else 0, 1)
        }
        for k, v in models.items()
    ], key=lambda x: x["total"], reverse=True)
    
    # Project breakdown
    projects = defaultdict(lambda: {"input": 0, "cached": 0, "output": 0, "thinking": 0, "total": 0, "sessions": 0, "turns": 0, "cost": 0})
    for s in filtered_sessions:
        p = s.get("project", "General")
        projects[p]["input"] += s.get("input_tokens", 0)
        projects[p]["cached"] += s.get("cached_tokens", 0)
        projects[p]["output"] += s.get("output_tokens", 0)
        projects[p]["thinking"] += s.get("thinking_tokens", 0)
        projects[p]["total"] += s.get("total_tokens", 0)
        projects[p]["sessions"] += 1
        projects[p]["turns"] += s.get("turn_count", 0)
        projects[p]["cost"] += s.get("cost", 0)
    
    projects_list = sorted([{"name": k, **v} for k, v in projects.items()], key=lambda x: x["total"], reverse=True)
    
    # Recent sessions
    now_ts = int(datetime.now().timestamp())
    recent_sessions = sorted(
        [
            {
                "convo_id": s["convo_id"],
                "title": s["title"],
                "project": s.get("project", "General"),
                "workspace_path": s.get("workspace_path", ""),
                "surface": s.get("surface", "OpenCode"),
                "source": s.get("source", "opencode"),
                "is_active": (now_ts - s.get("mtime", 0)) < 120,
                "is_recent": (now_ts - s.get("mtime", 0)) < 900,
                "date": s["date"],
                "created_at": s["created_at"],
                "duration_sec": s["duration_sec"],
                "turn_count": s["turn_count"],
                "total_tokens": s["total_tokens"],
                "input_tokens": s["input_tokens"],
                "cached_tokens": s["cached_tokens"],
                "output_tokens": s["output_tokens"],
                "thinking_tokens": s.get("thinking_tokens", 0),
                "tool_counts": s.get("tool_counts", {}),
                "tool_errors": s.get("tool_errors", 0),
                "model": s["model"],
                "cost": s.get("cost", 0)
            }
            for s in filtered_sessions
        ],
        key=lambda x: x["created_at"],
        reverse=True
    )[:50]
    
    # Streaks
    dates_list = sorted(list(set(s.get("date") for s in filtered_sessions if s.get("date"))))
    current_streak = 0
    longest_streak = 0
    if dates_list:
        date_objs = [datetime.strptime(d, '%Y-%m-%d').date() for d in dates_list]
        temp_streak = 1
        longest_streak = 1
        for i in range(1, len(date_objs)):
            if (date_objs[i] - date_objs[i-1]).days == 1:
                temp_streak += 1
                if temp_streak > longest_streak:
                    longest_streak = temp_streak
            else:
                temp_streak = 1
        today = datetime.now().date()
        date_set = set(date_objs)
        check = today if today in date_set else (today - timedelta(days=1) if (today - timedelta(days=1)) in date_set else None)
        if check:
            while check in date_set:
                current_streak += 1
                check -= timedelta(days=1)
    
    total_prompt_requests = total_input + total_cached
    cache_hit_rate = (total_cached / total_prompt_requests * 100) if total_prompt_requests > 0 else 0
    
    daily_list = [{"date": k, **v} for k, v in sorted(daily.items())]
    
    return {
        "time_range": {
            "start": start_date or (daily_list[0]["date"] if daily_list else ""),
            "end": end_date or (daily_list[-1]["date"] if daily_list else "")
        },
        "summary": {
            "total_tokens": total_tokens,
            "total_input_tokens": total_input,
            "total_cached_tokens": total_cached,
            "total_output_tokens": total_output,
            "total_thinking_tokens": total_thinking,
            "total_sessions": len(filtered_sessions),
            "total_turns": total_turns,
            "cache_hit_rate_pct": round(cache_hit_rate, 1),
            "total_cost": round(total_cost, 4)
        },
        "costs": {
            "est_spend": round(total_cost, 2),
            "cost_without_cache": round(total_cost, 2),
            "dollars_saved": 0.0,
            "savings_pct": 0.0
        },
        "streaks": {
            "active_days": len(dates_list),
            "current_streak": current_streak,
            "longest_streak": longest_streak
        },
        "quota": {
            "rolling_window_hours": 24,
            "window_tokens": total_tokens,
            "window_turns": total_turns,
            "window_sessions": len(filtered_sessions),
            "seconds_to_reset": 86400,
            "reset_countdown": "24h",
            "is_active": any(s.get("is_active") for s in recent_sessions),
            "is_recent": any(s.get("is_recent") for s in recent_sessions),
            "active_model": recent_sessions[0].get("model", "Unknown") if recent_sessions else "Unknown",
            "status": "Active" if any(s.get("is_active") for s in recent_sessions) else "Idle"
        },
        "hourly": hourly,
        "daily": daily_list,
        "all_daily": daily_list,
        "models": dict(models),
        "models_list": models_list,
        "surfaces": {"OpenCode": {"total": total_tokens, "sessions": len(filtered_sessions), "input": total_input, "cached": total_cached, "output": total_output}},
        "projects": projects_list,
        "top_tools": [],
        "recent_sessions": recent_sessions
    }

def build_demo_opencode_sessions():
    """Demo data for testing without OpenCode database."""
    base = datetime.now().replace(hour=10, minute=30, second=0, microsecond=0)
    specs = [
        (0, "My Project", "Claude Sonnet 4", 25, 15000, 2000, 8000, 1500, 45, {"read": 10, "write": 8, "bash": 7}),
        (1, "My Project", "GPT-4o", 18, 12000, 1500, 6500, 1200, 32, {"read": 8, "write": 5, "bash": 5}),
        (2, "Side Project", "Gemini 2.5 Pro", 30, 20000, 3000, 10000, 2000, 60, {"read": 15, "write": 10, "grep": 5}),
    ]
    sessions = {}
    for i, (ago, project, model, turns, inp, cached, out, think, dur_min, tools) in enumerate(specs):
        start = base - timedelta(days=ago)
        end = start + timedelta(minutes=dur_min)
        mtime = int(end.timestamp())
        sessions[f"opencode-demo-{i:02d}"] = {
            "convo_id": f"opencode-demo-{i:02d}",
            "mtime": mtime,
            "surface": "OpenCode",
            "created_at": start.strftime('%Y-%m-%d %H:%M:%S'),
            "date": start.strftime('%Y-%m-%d'),
            "duration_sec": dur_min * 60,
            "model": model,
            "project": project,
            "workspace_path": "",
            "title": f"OpenCode: {project} task #{i + 1}",
            "turn_count": turns,
            "input_tokens": inp,
            "cached_tokens": cached,
            "output_tokens": out,
            "thinking_tokens": think,
            "total_tokens": inp + cached + out,
            "tool_counts": tools,
            "tool_errors": 0,
            "cost": 0.05 * (inp + out) / 1000000,
            "source": "opencode"
        }
    return sessions

if __name__ == "__main__":
    force_sync = "--force" in sys.argv or "--rebuild" in sys.argv
    
    if "--demo" in sys.argv:
        sessions = build_demo_opencode_sessions()
    else:
        sessions = collect_opencode_sessions(force=force_sync)
    
    if "--json" in sys.argv:
        start_date = None
        end_date = None
        for i, arg in enumerate(sys.argv):
            if arg == "--start" and i + 1 < len(sys.argv):
                start_date = sys.argv[i + 1]
            if arg == "--end" and i + 1 < len(sys.argv):
                end_date = sys.argv[i + 1]
        data = generate_opencode_analytics(sessions, start_date, end_date)
        print(json.dumps(data))
    else:
        data = generate_opencode_analytics(sessions)
        s = data["summary"]
        c = data["costs"]
        st = data["streaks"]
        print("==================================================")
        print("      OPENCODE USAGE REPORT      ")
        print("==================================================")
        print(f"Total Sessions:         {s['total_sessions']}")
        print(f"Total Agent Turns:      {s['total_turns']:,}")
        print(f"Input Tokens:           {s['total_input_tokens']:,}")
        print(f"Cached Tokens:          {s['total_cached_tokens']:,}")
        print(f"Output Tokens:          {s['total_output_tokens']:,} (incl. Reasoning: {s['total_thinking_tokens']:,})")
        print(f"Total Tokens:           {s['total_tokens']:,}")
        print(f"Cache Hit Rate:         {s['cache_hit_rate_pct']}%")
        print(f"Estimated Cost:         ${c['est_spend']:.4f}")
        print(f"Coding Streak:          {st['current_streak']} days active (Best: {st['longest_streak']} days)")
        print("==================================================")