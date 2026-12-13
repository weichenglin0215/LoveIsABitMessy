"""
agent_chat.py — 小說產生器「🤖 AI 對話助理」的後端轉接層
================================================================================
前端（web/js/novel_agent_chat.js）負責整個「對話迴圈」：組系統提示詞、決定要給 AI 哪些工具、
在瀏覽器裡執行工具（直接讀寫小說的 state）、處理「套用／拒絕」卡片與上下文壓縮。
後端只做一件事：把前端送來的「一輪」請求轉成指定供應商的格式，串流呼叫，
再把 AI 的文字回覆與工具呼叫整理成統一格式回傳。

支援兩種供應商：
  1. 地端 Ollama：POST {OLLAMA_HOST}/api/chat（支援 tools 與 images），串流逐行 JSON。
  2. 雲端 Claude：官方 anthropic Python SDK 的 beta Messages API，串流事件。
     - API Key 優先讀取本機的 local_secrets.json（由前端「🔑」按鈕寫入，不進 git、不進 Supabase、不回傳給瀏覽器），
       沒有的話交給 SDK 自己找（環境變數 ANTHROPIC_API_KEY 等）。
     - 沒安裝 anthropic 套件時，只有 Claude 這條路會報錯，其他功能不受影響（延遲 import）。

前端送來的「中性」對話格式（每一則訊息）：
  { role:'user',      content:'文字', images:[{ media_type:'image/jpeg', data:'base64...' }] }
  { role:'assistant', content:'文字', tool_calls:[{ id, name, arguments:{...} }],
                      claude_content:[...Claude 原始內容區塊，含 thinking 簽章...]（僅 Claude 產生的回覆才有） }
  { role:'tool',      tool_call_id, name, content:'工具執行結果文字', is_error:true/false }

回傳（run_turn 的結果，前端從 /api/job 的 result 取得）：
  { provider, model, content, thinking, tool_calls:[{id,name,arguments,error?}], claude_content,
    stop_reason, usage:{ input_tokens, output_tokens, context_tokens }, cancelled, error }
"""

import json
import os
import random
import uuid
import urllib.request
import urllib.error

# 本機金鑰檔：與 debug_server.py 同一層（專案根目錄），已列入 .gitignore
SECRETS_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'local_secrets.json')

# Claude 可選模型（前端下拉選單）。context＝上下文視窗（token），用來畫用量圈
CLAUDE_MODELS = [
    {"id": "claude-opus-5-5", "label": "Claude Opus 5.5（預設）", "context": 1_000_000},
    {"id": "claude-sonnet-5-5", "label": "Claude Sonnet 5.5（較快、較便宜）", "context": 1_000_000},
    {"id": "claude-haiku-5-5", "label": "Claude Haiku 5.5（最快、最便宜）", "context": 1_000_000},
]

# 這兩個模型才帶「伺服器端備援」（安全分類器拒答時自動改由其他模型接手）；Haiku 5.5 沒有這個功能
CLAUDE_FALLBACK_MODELS = {"claude-opus-5-5", "claude-sonnet-5-5"}

# Claude beta 功能：
#   server-side-fallback-2026-07-01   拒答時自動備援（fallbacks="default"）
#   thinking-binding-controls-2026-08-01  思考區塊若因為歷史紀錄被改動而失效，改成「丟棄」而不是整個請求 400
CLAUDE_BETAS_WITH_FALLBACK = ["server-side-fallback-2026-07-01", "thinking-binding-controls-2026-08-01"]
CLAUDE_BETAS_NO_FALLBACK = ["thinking-binding-controls-2026-08-01"]


# ════════════════════════════════════════════════════════════════════════════
# 一、本機金鑰（local_secrets.json）
# ════════════════════════════════════════════════════════════════════════════

def _load_secrets() -> dict:
    """讀取本機金鑰檔；檔案不存在或格式錯誤時回傳空 dict"""
    try:
        with open(SECRETS_PATH, 'r', encoding='utf-8') as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def save_claude_key(api_key: str) -> bool:
    """
    寫入（或清除）Claude API Key。api_key 為空字串時刪除該欄位。
    回傳寫入後是否已設定金鑰。金鑰只存在本機檔案，不會回傳給瀏覽器。
    """
    data = _load_secrets()
    key = (api_key or '').strip()
    if key:
        data['anthropic_api_key'] = key
    else:
        data.pop('anthropic_api_key', None)
    with open(SECRETS_PATH, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    return bool(key)


def claude_key_status() -> str:
    """
    回傳目前 Claude 金鑰的來源，給前端顯示用（不含金鑰本身）：
      'file'  本機 local_secrets.json
      'env'   環境變數 ANTHROPIC_API_KEY
      ''      都沒有（SDK 仍可能從其他來源取得，例如 ant auth login 的設定檔）
    """
    if _load_secrets().get('anthropic_api_key'):
        return 'file'
    if os.environ.get('ANTHROPIC_API_KEY'):
        return 'env'
    return ''


def _anthropic_sdk_version() -> str:
    """回傳已安裝的 anthropic SDK 版本；沒安裝則回傳空字串"""
    try:
        import anthropic
        return getattr(anthropic, '__version__', 'unknown')
    except ImportError:
        return ''


# ════════════════════════════════════════════════════════════════════════════
# 二、模型清單（前端「供應商／模型」下拉選單）
# ════════════════════════════════════════════════════════════════════════════

def list_models(ollama_base_url: str) -> dict:
    """
    回傳兩種供應商的可用模型。Ollama 清單直接取自 /api/tags，
    其中 capabilities（tools／vision／thinking…）讓前端標示哪些模型能呼叫工具、能看圖。
    """
    ollama = []
    try:
        with urllib.request.urlopen(ollama_base_url + '/api/tags', timeout=10) as resp:
            data = json.loads(resp.read().decode('utf-8'))
        for m in data.get('models', []):
            details = m.get('details') or {}
            ollama.append({
                "name": m.get('name', ''),
                "capabilities": m.get('capabilities') or [],
                "context_length": details.get('context_length') or 0,
                "parameter_size": details.get('parameter_size') or '',
            })
    except Exception as e:
        # Ollama 沒開時回傳空清單即可，前端會顯示提示
        print(f">> [agent_chat] 讀取 Ollama 模型清單失敗：{type(e).__name__}: {e}")
    return {
        "ollama": ollama,
        "claude": CLAUDE_MODELS,
        "claude_key": claude_key_status(),
        "anthropic_sdk": _anthropic_sdk_version(),
    }


# ════════════════════════════════════════════════════════════════════════════
# 三、對外入口：執行一輪對話
# ════════════════════════════════════════════════════════════════════════════

def run_turn(params: dict, ollama_base_url: str, on_partial, is_cancelled, log) -> dict:
    """
    執行一輪 AI 呼叫（一次請求、一次回覆；工具由前端執行後再發下一輪）。
    @param params           前端送來的請求：provider, model, system, messages, tools, options
    @param ollama_base_url  Ollama 位址（debug_server._ollama_base_url()）
    @param on_partial       on_partial(text, thinking)：串流過程中回報目前累積的文字，供前端即時顯示
    @param is_cancelled     is_cancelled() → bool：使用者按了「停止」
    @param log              log(text)：寫入 CMD 與前端 LOG 欄
    """
    provider = params.get('provider') or 'ollama'
    if provider == 'claude':
        return _run_claude(params, on_partial, is_cancelled, log)
    return _run_ollama(params, ollama_base_url, on_partial, is_cancelled, log)


def _empty_result(provider: str, model: str) -> dict:
    """統一的回傳骨架"""
    return {
        "provider": provider, "model": model,
        "content": "", "thinking": "", "tool_calls": [], "claude_content": None,
        "stop_reason": "", "usage": {"input_tokens": 0, "output_tokens": 0, "context_tokens": 0},
        "cancelled": False, "error": None,
    }


# ════════════════════════════════════════════════════════════════════════════
# 四、地端 Ollama（/api/chat）
# ════════════════════════════════════════════════════════════════════════════

def _to_ollama_messages(system: str, messages: list) -> list:
    """把中性格式轉成 Ollama /api/chat 的 messages（圖片放在 user 訊息的 images 陣列，純 base64）"""
    out = []
    if system:
        out.append({"role": "system", "content": system})
    for m in messages or []:
        role = m.get('role')
        if role == 'user':
            msg = {"role": "user", "content": m.get('content') or ''}
            images = [img.get('data') for img in (m.get('images') or []) if img.get('data')]
            if images:
                msg["images"] = images
            out.append(msg)
        elif role == 'assistant':
            msg = {"role": "assistant", "content": m.get('content') or ''}
            calls = m.get('tool_calls') or []
            if calls:
                msg["tool_calls"] = [
                    {"id": c.get('id', ''), "function": {"name": c.get('name', ''), "arguments": c.get('arguments') or {}}}
                    for c in calls
                ]
            out.append(msg)
        elif role == 'tool':
            out.append({"role": "tool", "content": m.get('content') or '', "tool_name": m.get('name', '')})
    return out


def _to_ollama_tools(tools: list) -> list:
    """把前端的工具定義 {name, description, parameters} 轉成 Ollama（OpenAI 相容）的 function 格式"""
    return [
        {"type": "function", "function": {
            "name": t['name'], "description": t.get('description', ''),
            "parameters": t.get('parameters') or {"type": "object", "properties": {}}}}
        for t in (tools or [])
    ]


def _run_ollama(params: dict, base_url: str, on_partial, is_cancelled, log) -> dict:
    model = params.get('model') or 'gemma4'
    result = _empty_result('ollama', model)
    opts_in = params.get('options') or {}

    # 取樣參數：對話助理需要穩定地呼叫工具，溫度比寫小說低一些
    options = {
        "temperature": float(opts_in.get('temperature', 0.6)),
        "top_p": 0.9,
        "num_ctx": int(opts_in.get('num_ctx') or 16384),
        "num_predict": int(opts_in.get('num_predict') or 8192),
        "seed": random.randint(1, 2_147_483_647),
        "num_gpu": 999,  # 與 debug_server 其他功能一致：盡量全部放進 GPU
    }
    payload = {
        "model": model,
        "messages": _to_ollama_messages(params.get('system') or '', params.get('messages')),
        "stream": True,
        "keep_alive": "10m",
        # think：思考型模型（qwen3、gemma4…）是否先思考再回答；預設關閉以加快回應
        "think": bool(opts_in.get('think', False)),
        "options": options,
    }
    tools = _to_ollama_tools(params.get('tools'))
    if tools:
        payload["tools"] = tools

    log(f">> [對話助理] Ollama 模型：{model}｜訊息 {len(payload['messages'])} 則｜工具 {len(tools)} 個｜"
        f"num_ctx={options['num_ctx']}｜思考={'開' if payload['think'] else '關'}")

    text_parts, think_parts, tool_calls = [], [], []
    final_chunk = None
    req = urllib.request.Request(
        base_url + '/api/chat',
        data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
        method='POST', headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=3000) as resp:
            for raw_line in resp:
                # 使用者按下停止：跳出迴圈，with 結束時關閉連線，Ollama 偵測到斷線就會停止生成
                if is_cancelled():
                    result["cancelled"] = True
                    break
                line = raw_line.strip()
                if not line:
                    continue
                chunk = json.loads(line)
                if chunk.get('error'):
                    result["error"] = f"Ollama 錯誤：{chunk['error']}"
                    break
                msg = chunk.get('message') or {}
                if msg.get('content'):
                    text_parts.append(msg['content'])
                if msg.get('thinking'):
                    think_parts.append(msg['thinking'])
                for c in msg.get('tool_calls') or []:
                    fn = c.get('function') or {}
                    args = fn.get('arguments')
                    # 少數模型會把 arguments 回成 JSON 字串，這裡統一轉成物件
                    if isinstance(args, str):
                        try:
                            args = json.loads(args)
                        except json.JSONDecodeError:
                            args = {"_raw": args}
                    tool_calls.append({
                        "id": c.get('id') or ('call_' + uuid.uuid4().hex[:12]),
                        "name": fn.get('name', ''),
                        "arguments": args if isinstance(args, dict) else {},
                    })
                if msg.get('content') or msg.get('thinking'):
                    on_partial(''.join(text_parts), ''.join(think_parts))
                if chunk.get('done'):
                    final_chunk = chunk
                    break
    except urllib.error.HTTPError as e:
        body = e.read().decode('utf-8', errors='replace')
        try:
            body = json.loads(body).get('error', body)
        except (json.JSONDecodeError, AttributeError):
            pass
        hint = ''
        if 'does not support tools' in str(body):
            hint = '（這個模型不支援工具呼叫，請改選標示 🛠️ 的模型）'
        elif 'does not support' in str(body) and 'image' in str(body).lower():
            hint = '（這個模型不支援看圖，請改選標示 👁️ 的模型）'
        result["error"] = f"Ollama 回應 {e.code}：{body}{hint}"
    except Exception as e:
        result["error"] = f"無法連線到 Ollama：{type(e).__name__}: {e}"

    result["content"] = ''.join(text_parts).strip()
    result["thinking"] = ''.join(think_parts).strip()
    result["tool_calls"] = tool_calls
    if final_chunk:
        prompt_tokens = final_chunk.get('prompt_eval_count', 0) or 0
        output_tokens = final_chunk.get('eval_count', 0) or 0
        result["stop_reason"] = final_chunk.get('done_reason', '')
        result["usage"] = {"input_tokens": prompt_tokens, "output_tokens": output_tokens,
                           "context_tokens": prompt_tokens + output_tokens}
        warn = '　⚠️ 已逼近 num_ctx，較早的對話可能已被 Ollama 截掉，建議壓縮對話' \
            if prompt_tokens + output_tokens >= options['num_ctx'] * 0.95 else ''
        log(f">> [對話助理] Token：輸入 {prompt_tokens} + 輸出 {output_tokens} / num_ctx {options['num_ctx']}{warn}")
    return result


# ════════════════════════════════════════════════════════════════════════════
# 五、雲端 Claude（anthropic SDK，beta Messages API 串流）
# ════════════════════════════════════════════════════════════════════════════

def _to_claude_messages(messages: list) -> list:
    """
    把中性格式轉成 Claude Messages API 的 messages：
      - 使用者訊息：圖片區塊在前、文字在後。
      - AI 回覆：若有 claude_content（Claude 當時回傳的原始區塊，含 thinking 簽章）就原封不動送回；
                 否則（例如中途從 Ollama 換成 Claude）用文字＋tool_use 區塊重建。
      - 工具結果：連續的 tool 訊息合併成「一則」使用者訊息裡的多個 tool_result 區塊（Claude 的規定）。
    """
    out = []
    pending_results = []

    def flush_results():
        if pending_results:
            out.append({"role": "user", "content": list(pending_results)})
            pending_results.clear()

    for m in messages or []:
        role = m.get('role')
        if role == 'tool':
            block = {"type": "tool_result", "tool_use_id": m.get('tool_call_id', ''),
                     "content": m.get('content') or '（無內容）'}
            if m.get('is_error'):
                block["is_error"] = True
            pending_results.append(block)
            continue
        flush_results()
        if role == 'user':
            blocks = []
            for img in m.get('images') or []:
                if img.get('data'):
                    blocks.append({"type": "image", "source": {
                        "type": "base64", "media_type": img.get('media_type') or 'image/jpeg', "data": img['data']}})
            text = m.get('content') or ''
            if text.strip():
                blocks.append({"type": "text", "text": text})
            if blocks:
                out.append({"role": "user", "content": blocks})
        elif role == 'assistant':
            raw = m.get('claude_content')
            if raw:
                out.append({"role": "assistant", "content": raw})
                continue
            blocks = []
            if (m.get('content') or '').strip():
                blocks.append({"type": "text", "text": m['content']})
            for c in m.get('tool_calls') or []:
                blocks.append({"type": "tool_use", "id": c.get('id') or ('call_' + uuid.uuid4().hex[:12]),
                               "name": c.get('name', ''), "input": c.get('arguments') or {}})
            if blocks:
                out.append({"role": "assistant", "content": blocks})
    flush_results()
    return out


def _to_claude_tools(tools: list) -> list:
    """
    前端工具定義轉成 Claude 格式。eager_input_streaming：工具輸入（例如一整節改寫後的內文）
    邊產生邊串流，不必等伺服器整段緩衝完；代價是伺服器不再驗證輸入，所以前端執行工具前會自行檢查參數。
    """
    return [
        {"name": t['name'], "description": t.get('description', ''),
         "input_schema": t.get('parameters') or {"type": "object", "properties": {}},
         "eager_input_streaming": True}
        for t in (tools or [])
    ]


def _run_claude(params: dict, on_partial, is_cancelled, log) -> dict:
    model = params.get('model') or 'claude-opus-5-5'
    result = _empty_result('claude', model)
    try:
        import anthropic
    except ImportError:
        result["error"] = "後端尚未安裝 anthropic 套件，請在命令列執行：python -m pip install anthropic，再重新啟動 debug_server.py"
        return result

    opts_in = params.get('options') or {}
    secrets = _load_secrets()
    # 有本機金鑰就用；沒有就交給 SDK 依序找 ANTHROPIC_API_KEY 等來源
    client_kwargs = {}
    if secrets.get('anthropic_api_key'):
        client_kwargs['api_key'] = secrets['anthropic_api_key']
    # debug_server.py 若是從 Claude Code 裡面啟動的（環境變數 CLAUDECODE），會繼承 Claude Code 自己的
    # ANTHROPIC_BASE_URL（它內部用的代理位址），請求會被送到錯的地方。這種情況一律直接連 Anthropic 官方 API。
    if os.environ.get('CLAUDECODE') and os.environ.get('ANTHROPIC_BASE_URL'):
        client_kwargs['base_url'] = 'https://api.anthropic.com'
        log("⚠️ [對話助理] debug_server.py 是從 Claude Code 內啟動的，已忽略繼承來的 ANTHROPIC_BASE_URL，直接連線 api.anthropic.com")
    client = anthropic.Anthropic(**client_kwargs)

    effort = opts_in.get('effort') or 'medium'
    kwargs = {
        "model": model,
        "max_tokens": 64000,
        "messages": _to_claude_messages(params.get('messages')),
        # 思考：Claude 5.5 系列一律開啟（adaptive），display=summarized 讓前端能顯示思考摘要；
        # block_binding=drop_block：若較早的歷史被改動（例如壓縮、圖片移出），失效的思考區塊直接丟棄，不讓整個請求失敗
        "thinking": {"type": "adaptive", "display": "summarized",
                     "block_binding": {"prefix_mismatch_behavior": "drop_block"}},
        "output_config": {"effort": effort},
        # 自動提示詞快取：系統提示詞與工具清單固定不變，之後每輪只付快取讀取的價格
        "cache_control": {"type": "ephemeral"},
    }
    system = params.get('system') or ''
    if system:
        kwargs["system"] = [{"type": "text", "text": system}]
    tools = _to_claude_tools(params.get('tools'))
    if tools:
        kwargs["tools"] = tools
    if model in CLAUDE_FALLBACK_MODELS:
        kwargs["betas"] = CLAUDE_BETAS_WITH_FALLBACK
        kwargs["fallbacks"] = "default"   # 安全分類器拒答時，伺服器依拒答類別自動改由合適的模型接手
    else:
        kwargs["betas"] = CLAUDE_BETAS_NO_FALLBACK

    log(f">> [對話助理] Claude 模型：{model}｜訊息 {len(kwargs['messages'])} 則｜工具 {len(tools)} 個｜effort={effort}")

    text_parts, think_parts = [], []
    final = None
    for attempt in range(3):   # 只有「工具輸入 JSON 完全無法解析」才重試，最多再試 2 次
        text_parts, think_parts = [], []
        try:
            with client.beta.messages.stream(**kwargs) as stream:
                for event in stream:
                    if is_cancelled():
                        result["cancelled"] = True
                        break
                    if event.type == 'text':
                        text_parts.append(event.text)
                        on_partial(''.join(text_parts), ''.join(think_parts))
                    elif event.type == 'thinking':
                        think_parts.append(event.thinking)
                        on_partial(''.join(text_parts), ''.join(think_parts))
                if not result["cancelled"]:
                    final = stream.get_final_message()
            break
        except ValueError as e:
            # eager_input_streaming 下，SDK 遇到完全無法解析的工具輸入 JSON 會在串流中丟出 ValueError
            log(f">> [對話助理] 工具輸入 JSON 無法解析（第 {attempt + 1} 次）：{e}")
            if attempt == 2:
                result["error"] = f"Claude 產生的工具參數格式錯誤，已重試仍失敗：{e}"
                return result
        except anthropic.AuthenticationError:
            result["error"] = "Claude API Key 無效或未設定，請按對話視窗的 🔑 設定金鑰"
            return result
        except anthropic.PermissionDeniedError as e:
            result["error"] = f"Claude API Key 沒有權限：{e.message}"
            return result
        except anthropic.RateLimitError:
            result["error"] = "Claude 請求太頻繁（429），請稍後再試"
            return result
        except anthropic.BadRequestError as e:
            result["error"] = f"Claude 拒絕這個請求（400）：{e.message}"
            return result
        except anthropic.APIStatusError as e:
            result["error"] = f"Claude 伺服器錯誤（{e.status_code}）：{e.message}"
            return result
        except anthropic.APIConnectionError as e:
            result["error"] = f"無法連線到 Claude：{e}"
            return result

    result["content"] = ''.join(text_parts).strip()
    result["thinking"] = ''.join(think_parts).strip()
    if final is None:
        return result   # 使用者中止：只回傳已產生的文字

    # 原始內容區塊（含 thinking 簽章、fallback 區塊）原封不動交給前端保存，下一輪再原封不動送回
    blocks = [b.to_dict(exclude_none=True) for b in final.content]
    result["claude_content"] = blocks
    result["stop_reason"] = final.stop_reason or ''
    result["model"] = final.model or model   # 伺服器端備援接手時，實際回答的模型會不同
    tool_calls = []
    for b in blocks:
        if b.get('type') == 'tool_use':
            call = {"id": b.get('id', ''), "name": b.get('name', ''), "arguments": b.get('input') or {}}
            # 輸出達到上限時，最後一個工具的參數可能被截斷：標記錯誤，前端不執行、直接回報錯誤給 AI
            if final.stop_reason == 'max_tokens':
                call["error"] = "回覆長度達到上限，工具參數可能被截斷，未執行。請把內容分成較小的段落再試一次。"
            tool_calls.append(call)
    result["tool_calls"] = tool_calls
    if final.stop_reason == 'refusal':
        result["content"] = (result["content"] + "\n\n（Claude 拒絕回應這個請求）").strip()

    u = final.usage
    input_tokens = (u.input_tokens or 0) + (getattr(u, 'cache_read_input_tokens', 0) or 0) \
        + (getattr(u, 'cache_creation_input_tokens', 0) or 0)
    output_tokens = u.output_tokens or 0
    result["usage"] = {"input_tokens": input_tokens, "output_tokens": output_tokens,
                       "context_tokens": input_tokens + output_tokens}
    log(f">> [對話助理] Token：輸入 {input_tokens}（快取讀取 {getattr(u, 'cache_read_input_tokens', 0) or 0}）"
        f"＋輸出 {output_tokens}｜實際模型：{result['model']}｜結束原因：{result['stop_reason']}")
    return result
