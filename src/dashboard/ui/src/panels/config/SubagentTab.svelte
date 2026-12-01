<script>
  export let config;
  export let newBaseSkill = "";
  export let addBaseSkill;
  export let removeBaseSkill;
  export let resetBaseSkills;
  export let newBannedWord = "";
  export let addBannedWord;
  export let removeBannedWord;
  export let resetBannedWords;
</script>

<h3 class="card-title text-sm">
  <i class="fa-solid fa-robot opacity-50 mr-1"></i> CodeAct
</h3>
<p class="text-xs opacity-50 mb-3">CodeAct 执行引擎和注意力系统参数。</p>
{#if config.subagent}
  <div class="cfg-grid-2">
    <label class="cfg-field"
      ><span class="cfg-label"
        ><i class="fa-solid fa-rotate-right restart-icon"></i> 最大 Sandbox</span
      >
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        bind:value={config.subagent.maxSandboxInstances}
        placeholder="5"
      /></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">空闲超时 (ms)</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        bind:value={config.subagent.sandboxIdleTimeout}
        placeholder="600000"
      /></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">轮询间隔 (ms)</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        bind:value={config.subagent.pollInterval}
        placeholder="5000"
      /></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">Alert 阈值</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        bind:value={config.subagent.alertEngagementThreshold}
        placeholder="60"
      /></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">Post-task 窗口 (ms)</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        bind:value={config.subagent.postTaskWindowMs}
        min="0"
        step="1000"
        placeholder="120000"
      />
      <span class="text-xs opacity-50 mt-1">Subagent 发言后等待群聊发酵，并在窗口内接管 L0 追问。</span></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">直接提及快速通路 (Direct Fast-Path)</span>
      <input
        type="checkbox"
        class="toggle toggle-xs toggle-primary"
        checked={config.subagent.directFastPath !== false}
        on:change={(e) => {
          config.subagent.directFastPath = e.target.checked;
          config = config;
        }}
      />
      <span class="text-xs opacity-50 mt-1">开启后，DM / @ / 名字提及 / 回复 bot 将跳过 Meta 直达 Subagent，大幅降低响应延迟。默认开启。</span></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">快速通路合并防抖 (ms)</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        bind:value={config.subagent.directFastPathDebounceMs}
        min="0"
        step="100"
        placeholder="1000"
      />
      <span class="text-xs opacity-50 mt-1">直达 Subagent 前短暂等待以合并同一用户的连续刷屏消息（默认 1000ms，0 为立即派发）。</span></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">限制写入到绑定 Chat</span>
      <input
        type="checkbox"
        class="toggle toggle-xs"
        bind:checked={config.subagent.restrictAdapterWritesToBoundChat}
      />
      <span class="text-xs opacity-50 mt-1">开启后，Sandbox 只能通过 adapter 向当前绑定的 chatId 发送消息。</span></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">重复消息拦截</span>
      <input
        type="checkbox"
        class="toggle toggle-xs"
        bind:checked={config.subagent.deduplicateSentMessages}
      />
      <span class="text-xs opacity-50 mt-1">开启后，同一 session 内已真正发送成功的相同内容会被拦截。默认开启。</span></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">Post-task 图片识别</span>
      <input
        type="checkbox"
        class="toggle toggle-xs"
        checked={config.subagent.postTaskFollowUpImageRecognition !== false}
        on:change={(e) => {
          config.subagent.postTaskFollowUpImageRecognition = e.target.checked;
          config = config;
        }}
      />
      <span class="text-xs opacity-50 mt-1">开启后，post-task follow-up 判定器会识别新消息中的图片（判定模型支持 vision 时内联图片）；关闭则仅用占位文本以节省开销。默认开启。</span></label
    >
  </div>
  <div class="divider text-xs opacity-50 my-3">CodeAct</div>
  <div class="cfg-grid-3">
    <label class="cfg-field"
      ><span class="cfg-label">最大轮次</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        value={config.subagent.codeAct?.maxTurns ?? ""}
        on:input={(e) => {
          if (!config.subagent.codeAct) config.subagent.codeAct = {};
          config.subagent.codeAct.maxTurns = Number(e.target.value) || undefined;
          config = config;
        }}
        placeholder="30"
      /></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">执行超时 (ms)</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        value={config.subagent.codeAct?.maxExecutionTimeMs ?? ""}
        on:input={(e) => {
          if (!config.subagent.codeAct) config.subagent.codeAct = {};
          config.subagent.codeAct.maxExecutionTimeMs = Number(e.target.value) || undefined;
          config = config;
        }}
        placeholder="60000"
      /></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">最大消息</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        value={config.subagent.codeAct?.maxSessionMessages ?? ""}
        on:input={(e) => {
          if (!config.subagent.codeAct) config.subagent.codeAct = {};
          config.subagent.codeAct.maxSessionMessages = Number(e.target.value) || undefined;
          config = config;
        }}
        placeholder="100"
      /></label
    >
  </div>
  <div class="divider text-xs opacity-50 my-3">Meta-CodeAct 历史窗口</div>
  <p class="text-xs opacity-40 mb-2">超过软上限后，Meta 历史会批量裁回较小窗口，减少连续多轮的小步裁剪带来的 cache miss。</p>
  <div class="cfg-grid-3">
    <label class="cfg-field"
      ><span class="cfg-label">软上限字符数</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        value={config.subagent.metaHistory?.softCharLimit ?? ""}
        on:input={(e) => {
          if (!config.subagent.metaHistory) config.subagent.metaHistory = {};
          config.subagent.metaHistory.softCharLimit = Number(e.target.value) || undefined;
          config = config;
        }}
        placeholder="18000"
      /></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">裁剪回落字符</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        value={config.subagent.metaHistory?.trimTargetChars ?? ""}
        on:input={(e) => {
          if (!config.subagent.metaHistory) config.subagent.metaHistory = {};
          config.subagent.metaHistory.trimTargetChars = Number(e.target.value) || undefined;
          config = config;
        }}
        placeholder="10000"
      /></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">至少保留消息</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        value={config.subagent.metaHistory?.minMessages ?? ""}
        on:input={(e) => {
          if (!config.subagent.metaHistory) config.subagent.metaHistory = {};
          config.subagent.metaHistory.minMessages = Number(e.target.value) || undefined;
          config = config;
        }}
        placeholder="8"
      /></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">硬上限消息数</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        value={config.subagent.metaHistory?.hardMessageLimit ?? ""}
        on:input={(e) => {
          if (!config.subagent.metaHistory) config.subagent.metaHistory = {};
          config.subagent.metaHistory.hardMessageLimit = Number(e.target.value) || undefined;
          config = config;
        }}
        placeholder="48"
      /></label
    >
    <label class="cfg-field"
      ><span class="cfg-label">硬裁剪回落消息</span>
      <input
        type="number"
        class="input input-xs input-bordered w-full"
        value={config.subagent.metaHistory?.trimTargetMessages ?? ""}
        on:input={(e) => {
          if (!config.subagent.metaHistory) config.subagent.metaHistory = {};
          config.subagent.metaHistory.trimTargetMessages = Number(e.target.value) || undefined;
          config = config;
        }}
        placeholder="32"
      /></label
    >
  </div>
  <div class="divider text-xs opacity-50 my-3"><i class="fa-solid fa-puzzle-piece mr-1"></i>常驻模块 (Base Skills)</div>
  <p class="text-xs opacity-40 mb-2">
    始终对 CodeAct 可见的模块。平台 adapter（telegram/discord）会自动包含，无需在此列举。
  </p>
  <div class="flex flex-wrap gap-1.5 mb-2">
    {#each config.subagent.baseSkills || [] as sk}
      <span class="badge badge-sm badge-outline gap-1">
        {sk}
        <button class="btn btn-ghost btn-xs px-0" on:click={() => removeBaseSkill(sk)}>×</button>
      </span>
    {/each}
  </div>
  <div class="flex gap-1">
    <input
      type="text"
      class="input input-xs input-bordered flex-1"
      bind:value={newBaseSkill}
      placeholder="模块名…"
      on:keydown={(e) => e.key === "Enter" && addBaseSkill()}
    />
    <button class="btn btn-xs btn-outline btn-primary" on:click={addBaseSkill}>
      <i class="fa-solid fa-plus"></i> 添加
    </button>
    <button class="btn btn-xs btn-outline btn-ghost" on:click={resetBaseSkills} title="重置为默认值">
      <i class="fa-solid fa-rotate-left"></i>
    </button>
  </div>
  <div class="divider text-xs opacity-50 my-3"><i class="fa-solid fa-ban mr-1"></i>禁用词 (Banned Words)</div>
  <p class="text-xs opacity-40 mb-2">
    发言中包含以下词语时，消息将被拦截并要求 LLM 改写。清空列表可完全禁用检查。
  </p>
  <div class="flex flex-wrap gap-1.5 mb-2">
    {#each config.subagent.bannedWords || [] as w}
      <span class="badge badge-sm badge-outline badge-warning gap-1">
        {w}
        <button class="btn btn-ghost btn-xs px-0" on:click={() => removeBannedWord(w)}>×</button>
      </span>
    {/each}
  </div>
  <div class="flex gap-1">
    <input
      type="text"
      class="input input-xs input-bordered flex-1"
      bind:value={newBannedWord}
      placeholder="添加禁用词…"
      on:keydown={(e) => e.key === "Enter" && addBannedWord()}
    />
    <button class="btn btn-xs btn-outline btn-warning" on:click={addBannedWord}>
      <i class="fa-solid fa-plus"></i> 添加
    </button>
    <button class="btn btn-xs btn-outline btn-ghost" on:click={resetBannedWords} title="重置为默认值">
      <i class="fa-solid fa-rotate-left"></i>
    </button>
  </div>
  {#if config.outputPolisher}
    <div class="divider text-xs opacity-50 my-3"><i class="fa-solid fa-wand-magic-sparkles mr-1"></i>最终输出文字润色模型 (去 AI 味)</div>
    <p class="text-xs opacity-40 mb-2">
      在文本消息发往平台前，调用「组件路由 → polisher」指定的轻量模型按人设与近期群聊语境润色措辞。超时或异常时自动回退原文。提示词可在「System Prompts → polisher/output-polish.md」编辑。
    </p>
    <div class="cfg-grid-2">
      <label class="cfg-field">
        <span class="cfg-label">启用最终输出润色</span>
        <div class="flex items-center gap-2 mt-0.5">
          <input
            type="checkbox"
            class="toggle toggle-xs toggle-primary"
            checked={config.outputPolisher.enabled === true}
            on:change={(e) => {
              config.outputPolisher.enabled = e.target.checked;
              config = config;
            }}
          />
          <span class="text-xs {config.outputPolisher.enabled ? 'text-success' : 'opacity-50'}">
            {config.outputPolisher.enabled ? "已启用" : "已关闭"}
          </span>
        </div>
        <span class="text-xs opacity-50 mt-1">关闭后消息直接原样发送（保留组件路由中的 <code>polisher</code> 配置，随时可重新打开）。</span>
      </label>
      <label class="cfg-field" class:opacity-50={!config.outputPolisher.enabled}>
        <span class="cfg-label">强制关闭 Thinking</span>
        <input
          type="checkbox"
          class="toggle toggle-xs"
          checked={config.outputPolisher.disableThinking !== false}
          on:change={(e) => {
            config.outputPolisher.disableThinking = e.target.checked;
            config = config;
          }}
        />
        <span class="text-xs opacity-50 mt-1">强烈建议开启，避免润色步骤触发长思维链拖慢回复。</span>
      </label>
      <label class="cfg-field" class:opacity-50={!config.outputPolisher.enabled}>
        <span class="cfg-label">跳过代码块与 JSON</span>
        <input
          type="checkbox"
          class="toggle toggle-xs"
          checked={config.outputPolisher.skipCodeBlocks !== false}
          on:change={(e) => {
            config.outputPolisher.skipCodeBlocks = e.target.checked;
            config = config;
          }}
        />
        <span class="text-xs opacity-50 mt-1">包含代码块或 JSON 载荷的消息直接原样发出，避免破坏格式。</span>
      </label>
      <label class="cfg-field" class:opacity-50={!config.outputPolisher.enabled}>
        <span class="cfg-label">最短润色字数</span>
        <input
          type="number"
          class="input input-xs input-bordered w-full"
          bind:value={config.outputPolisher.minChars}
          min="0"
          placeholder="4"
        />
        <span class="text-xs opacity-50 mt-1">低于此字数的极短消息（如“好”“？”）直接跳过润色。</span>
      </label>
      <label class="cfg-field" class:opacity-50={!config.outputPolisher.enabled}>
        <span class="cfg-label">附带上下文条数</span>
        <input
          type="number"
          class="input input-xs input-bordered w-full"
          bind:value={config.outputPolisher.contextMessages}
          min="0"
          max="20"
          placeholder="6"
        />
        <span class="text-xs opacity-50 mt-1">参考最近 N 条聊天记录以匹配当前群聊语境与语气。</span>
      </label>
    </div>
    <label class="cfg-field mt-2" class:opacity-50={!config.outputPolisher.enabled}>
      <span class="cfg-label">额外润色要求（可选）</span>
      <textarea
        class="textarea textarea-xs textarea-bordered w-full"
        rows="2"
        value={config.outputPolisher.customPrompt ?? ""}
        on:input={(e) => {
          config.outputPolisher.customPrompt = e.target.value || undefined;
          config = config;
        }}
        placeholder="例如：说话更口语简短、尽量少用标点、不要出现书面语..."
      ></textarea>
    </label>
  {/if}
{/if}
