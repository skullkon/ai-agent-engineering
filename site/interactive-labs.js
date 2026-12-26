(() => {
  'use strict';

  const TRACKS = [
    {
      id: 'all',
      label: 'Все',
      title: 'Полный учебник (20 глав)',
      chapters: null,
    },
    {
      id: 'weekend',
      label: 'Быстрый',
      title: 'Быстрый трек за выходные (6 глав)',
      chapters: ['00', '05', '07', '09', '10', '17'],
    },
    {
      id: 'infra',
      label: 'LLM',
      title: 'Инфраструктура и инференс (6 глав)',
      chapters: ['01', '02', '03', '04', '05', '06'],
    },
    {
      id: 'agents',
      label: 'Агенты',
      title: 'Продакшн-агенты и качество (9 глав)',
      chapters: ['07', '08', '09', '10', '11', '12', '13', '14', '15'],
    },
    {
      id: 'factory',
      label: 'SDLC',
      title: 'AI-Native разработка и Software Factory (4 главы)',
      chapters: ['16', '17', '18', '19'],
    },
  ];

  const SEARCH_SUGGESTIONS = [
    'KV-cache',
    'FlashAttention',
    'MCP',
    'pass^k',
    'AGENTS.md',
    'RRF',
    'Prompt Injection',
    'Temporal',
  ];

  // 4 real interactive engineering calculators mapped by chapter slug
  const LABS = {
    '05-inference-kv-cache-and-serving': {
      title: 'Интерактивный калькулятор KV-Cache и пропускной способности H100',
      subtitle: 'Проверьте, когда батч упирается в VRAM или в полосу пропускания HBM3 (3.35 TB/s на один H100 80 GB).',
      mount(container) {
        const presets = {
          llama70_gqa: {
            name: 'Llama 3 70B (GQA-8)',
            paramsB: 70,
            layers: 80,
            kvHeads: 8,
            headDim: 128,
            mlaBytesPerToken: null,
            activeParamsB: 70,
            note: 'Стандартная схема GQA-8: 8 KV-голов на 64 Q-головы (сжатие 8x к MHA).',
          },
          hyp70_mha: {
            name: 'Гипотетический 70B (MHA-64)',
            paramsB: 70,
            layers: 80,
            kvHeads: 64,
            headDim: 128,
            mlaBytesPerToken: null,
            activeParamsB: 70,
            note: 'Классический Multi-Head Attention без разделения KV-голов: память растёт в 8 раз быстрее.',
          },
          deepseek_v3_mla: {
            name: 'DeepSeek-V3 671B/37B (MLA)',
            paramsB: 671,
            layers: 61,
            kvHeads: 0,
            headDim: 0,
            mlaBytesPerToken: 61 * (512 + 64),
            activeParamsB: 37,
            note: 'В KV-кэше хранится только латентный вектор (512 + 64 = 576 элементов на слой), веса все в VRAM, но decode читает ~37B активных параметров.',
          },
          llama8_gqa: {
            name: 'Llama 3 8B (GQA-8)',
            paramsB: 8,
            layers: 32,
            kvHeads: 8,
            headDim: 128,
            mlaBytesPerToken: null,
            activeParamsB: 8,
            note: 'Компактная модель для высокой конкурентности на одном GPU.',
          },
        };

        const state = {
          preset: 'llama70_gqa',
          contextK: 32,
          batch: 8,
          bytes: 2,
        };

        container.innerHTML = `
          <div class="lab-controls-grid">
            <label class="lab-field">
              <span>Архитектура модели</span>
              <select data-el="preset">
                ${Object.entries(presets).map(([k, p]) => `<option value="${k}">${p.name}</option>`).join('')}
              </select>
            </label>
            <label class="lab-field">
              <span>Точность весов и KV</span>
              <select data-el="bytes">
                <option value="2" selected>BF16 / FP16 (2 байта)</option>
                <option value="1">FP8 (1 байт)</option>
                <option value="0.5">INT4 (0.5 байта)</option>
              </select>
            </label>
            <label class="lab-field">
              <span>Длина контекста L: <strong class="mono-val" data-el="ctxVal">32K</strong></span>
              <input type="range" data-el="ctx" min="4" max="128" step="4" value="32">
            </label>
            <label class="lab-field">
              <span>Размер батча B: <strong class="mono-val" data-el="batchVal">8</strong></span>
              <input type="range" data-el="batch" min="1" max="64" step="1" value="8">
            </label>
          </div>
          <div class="lab-metrics">
            <div class="lab-metric">
              <div class="lab-metric-label">Веса модели</div>
              <div class="lab-metric-value" data-el="weights">-</div>
            </div>
            <div class="lab-metric">
              <div class="lab-metric-label">KV-Cache (батч)</div>
              <div class="lab-metric-value" data-el="kv">-</div>
            </div>
            <div class="lab-metric">
              <div class="lab-metric-label">Минимум H100 80 GB</div>
              <div class="lab-metric-value" data-el="gpus">-</div>
            </div>
            <div class="lab-metric">
              <div class="lab-metric-label">Оценка TPOT (memory-bound)</div>
              <div class="lab-metric-value" data-el="tpot">-</div>
            </div>
            <div class="lab-metric">
              <div class="lab-metric-label">Оценка throughput</div>
              <div class="lab-metric-value" data-el="tps">-</div>
            </div>
          </div>
          <div class="lab-bar-wrap" aria-label="Распределение VRAM">
            <div class="lab-bar-legend">
              <span>Доля весов: <strong data-el="shareW">-</strong></span>
              <span>Доля KV-cache: <strong data-el="shareK">-</strong></span>
              <span>Суммарно: <strong data-el="totalVram">-</strong></span>
            </div>
            <div class="lab-bar">
              <div class="lab-bar-seg seg-primary" data-el="barW" style="width:50%"></div>
              <div class="lab-bar-seg seg-teal" data-el="barK" style="width:50%"></div>
            </div>
          </div>
          <p class="lab-note" data-el="note"></p>
        `;

        const q = name => container.querySelector(`[data-el="${name}"]`);

        function recalc() {
          const p = presets[state.preset];
          const L = state.contextK * 1024;
          const B = state.batch;
          const bytes = state.bytes;

          const weightsGiB = (p.paramsB * 1e9 * bytes) / (1024 ** 3);
          const elemsPerToken = p.mlaBytesPerToken !== null
            ? p.mlaBytesPerToken
            : 2 * p.layers * p.kvHeads * p.headDim;
          const kvBytes = elemsPerToken * L * B * bytes;
          const kvGiB = kvBytes / (1024 ** 3);
          const totalGiB = weightsGiB + kvGiB;

          // ~72 GiB usable per H100 80 GB after runtime/activation headroom
          const minGpus = Math.max(1, Math.ceil(totalGiB / 72));
          const activeWeightsBytes = p.activeParamsB * 1e9 * bytes;
          const bytesReadPerStep = activeWeightsBytes + kvBytes;
          const clusterBwBytesPerSec = minGpus * 3.35e12 * 0.72; // realistic ~72% HBM3 efficiency
          const tpotMs = (bytesReadPerStep / clusterBwBytesPerSec) * 1000;
          const tokPerSec = (B / tpotMs) * 1000;

          q('ctxVal').textContent = `${state.contextK}K`;
          q('batchVal').textContent = String(B);
          q('weights').textContent = `${weightsGiB.toFixed(1)} GiB`;
          q('kv').textContent = `${kvGiB.toFixed(1)} GiB`;
          q('gpus').textContent = `${minGpus} x H100`;
          q('tpot').textContent = `${tpotMs.toFixed(1)} ms`;
          q('tps').textContent = `${Math.round(tokPerSec).toLocaleString('ru-RU')} ток/с`;

          const wPct = totalGiB > 0 ? Math.round((weightsGiB / totalGiB) * 100) : 50;
          const kPct = 100 - wPct;
          q('barW').style.width = `${wPct}%`;
          q('barK').style.width = `${kPct}%`;
          q('shareW').textContent = `${wPct}%`;
          q('shareK').textContent = `${kPct}%`;
          q('totalVram').textContent = `${totalGiB.toFixed(1)} GiB`;

          const bottleneck = kvGiB > weightsGiB
            ? 'Доминирует KV-cache: выигрыш дадут FP8 KV-кэш, prefix caching или переход на модель с MLA/GQA.'
            : 'Доминируют веса модели: оптимизация квантизации весов сильнее всего снизит TPOT и число GPU.';
          q('note').textContent = `${p.note} ${bottleneck}`;
        }

        q('preset').addEventListener('change', e => { state.preset = e.target.value; recalc(); });
        q('bytes').addEventListener('change', e => { state.bytes = parseFloat(e.target.value); recalc(); });
        q('ctx').addEventListener('input', e => { state.contextK = parseInt(e.target.value, 10); recalc(); });
        q('batch').addEventListener('input', e => { state.batch = parseInt(e.target.value, 10); recalc(); });
        recalc();
      },
    },

    '07-compound-ai-and-agent-loop': {
      title: 'Симулятор накопления ошибок (p^k) и квадратичного роста контекста',
      subtitle: 'Посмотрите, как надёжность одного шага и число итераций влияют на итоговый успех и стоимость токенов без Observation Masking.',
      mount(container) {
        const state = { stepReliability: 95, steps: 12, toolTokens: 1200 };
        const basePrompt = 2500;
        const reasoningTokens = 250;

        container.innerHTML = `
          <div class="lab-controls-grid">
            <label class="lab-field">
              <span>Надёжность одного шага p: <strong class="mono-val" data-el="pVal">95%</strong></span>
              <input type="range" data-el="p" min="80" max="99" step="1" value="95">
            </label>
            <label class="lab-field">
              <span>Число шагов k: <strong class="mono-val" data-el="kVal">12</strong></span>
              <input type="range" data-el="k" min="1" max="30" step="1" value="12">
            </label>
            <label class="lab-field lab-span-2">
              <span>Средний вывод одного инструмента: <strong class="mono-val" data-el="tVal">1 200 ток.</strong></span>
              <input type="range" data-el="t" min="300" max="4000" step="100" value="1200">
            </label>
          </div>
          <div class="lab-metrics">
            <div class="lab-metric">
              <div class="lab-metric-label">Успех цепочки p^k</div>
              <div class="lab-metric-value" data-el="pk">-</div>
            </div>
            <div class="lab-metric">
              <div class="lab-metric-label">Входные токены (сырой лог)</div>
              <div class="lab-metric-value" data-el="rawTok">-</div>
            </div>
            <div class="lab-metric">
              <div class="lab-metric-label">С Observation Masking (окно 2)</div>
              <div class="lab-metric-value" data-el="maskTok">-</div>
            </div>
            <div class="lab-metric">
              <div class="lab-metric-label">Экономия токенов</div>
              <div class="lab-metric-value" data-el="save">-</div>
            </div>
          </div>
          <div class="lab-bar-wrap">
            <div class="lab-bar-legend">
              <span>Вероятность сквозного прохождения без сбоев</span>
              <strong data-el="pkBadge">-</strong>
            </div>
            <div class="lab-bar">
              <div class="lab-bar-seg" data-el="pkBar" style="width:54%"></div>
            </div>
          </div>
          <p class="lab-note" data-el="note"></p>
        `;

        const q = name => container.querySelector(`[data-el="${name}"]`);

        function recalc() {
          const p = state.stepReliability / 100;
          const k = state.steps;
          const t = state.toolTokens;

          const pk = Math.pow(p, k) * 100;
          let rawInput = 0;
          let maskedInput = 0;
          for (let i = 0; i < k; i++) {
            rawInput += basePrompt + i * (t + reasoningTokens);
            const fullWindow = Math.min(i, 2) * t;
            const olderMasked = Math.max(0, i - 2) * 80;
            maskedInput += basePrompt + fullWindow + olderMasked + i * reasoningTokens;
          }
          const ratio = maskedInput > 0 ? rawInput / maskedInput : 1;

          q('pVal').textContent = `${state.stepReliability}%`;
          q('kVal').textContent = String(k);
          q('tVal').textContent = `${t.toLocaleString('ru-RU')} ток.`;
          q('pk').textContent = `${pk.toFixed(1)}%`;
          q('pkBadge').textContent = `${pk.toFixed(1)}%`;
          q('rawTok').textContent = `${(rawInput / 1000).toFixed(1)}K`;
          q('maskTok').textContent = `${(maskedInput / 1000).toFixed(1)}K`;
          q('save').textContent = `${ratio.toFixed(2)}x`;

          const bar = q('pkBar');
          bar.style.width = `${Math.max(2, Math.round(pk))}%`;
          bar.className = `lab-bar-seg ${pk >= 75 ? 'seg-teal' : pk >= 45 ? 'seg-amber' : 'seg-red'}`;

          let rec = 'Хорошая зона для автономного цикла при наличии валидации аргументов и retry.';
          if (pk < 50) {
            rec = 'Высокий риск сбоя: разбейте задачу на детерминированный workflow с проверками или добавьте явные гейты верификации между шагами.';
          } else if (k <= 4) {
            rec = 'Короткий маршрут: здесь чаще выигрывает простой chain/router без цикла агента.';
          }
          q('note').textContent = rec;
        }

        q('p').addEventListener('input', e => { state.stepReliability = parseInt(e.target.value, 10); recalc(); });
        q('k').addEventListener('input', e => { state.steps = parseInt(e.target.value, 10); recalc(); });
        q('t').addEventListener('input', e => { state.toolTokens = parseInt(e.target.value, 10); recalc(); });
        recalc();
      },
    },

    '08-production-rag': {
      title: 'Лаборатория Hybrid Search: слияние рангов Reciprocal Rank Fusion (RRF)',
      subtitle: 'Посмотрите, как формула RRF = 1/(k + r_bm25) + 1/(k + r_dense) вытягивает документ, который один из ретриверов опустил.',
      mount(container) {
        const docs = [
          { id: 'doc_postmortem', title: 'Постмортем: ERR_POOL_EXHAUSTED в checkout-api', fixedBm25: 1, fixedDense: 8 },
          { id: 'doc_rfc', title: 'RFC-142: Ограничения пула соединений PgBouncer', fixedBm25: 4, fixedDense: 1 },
          { id: 'doc_runbook', title: 'Ранбук дежурного: таймауты БД и circuit breaker', fixedBm25: 2, fixedDense: 2 },
          { id: 'doc_changelog', title: 'Changelog v4.8: правки логирования ошибок', fixedBm25: 3, fixedDense: 6 },
        ];
        const state = { k: 60, targetBm25: 1, targetDense: 8 };

        container.innerHTML = `
          <div class="lab-controls-grid">
            <label class="lab-field">
              <span>Константа сглаживания k: <strong class="mono-val" data-el="kVal">60</strong></span>
              <input type="range" data-el="k" min="1" max="100" step="1" value="60">
            </label>
            <label class="lab-field">
              <span>Ранг BM25 для постмортема: <strong class="mono-val" data-el="bVal">#1</strong></span>
              <input type="range" data-el="b" min="1" max="10" step="1" value="1">
            </label>
            <label class="lab-field lab-span-2">
              <span>Ранг Dense для постмортема: <strong class="mono-val" data-el="dVal">#8</strong></span>
              <input type="range" data-el="d" min="1" max="10" step="1" value="8">
            </label>
          </div>
          <div class="table-wrap">
            <table class="lab-table">
              <thead>
                <tr>
                  <th>Позиция</th>
                  <th>Документ</th>
                  <th>BM25 rank</th>
                  <th>Dense rank</th>
                  <th>RRF Score</th>
                </tr>
              </thead>
              <tbody data-el="tbody"></tbody>
            </table>
          </div>
          <p class="lab-note" data-el="note"></p>
        `;

        const q = name => container.querySelector(`[data-el="${name}"]`);

        function recalc() {
          const k = state.k;
          const rows = docs.map(d => {
            const bm25 = d.id === 'doc_postmortem' ? state.targetBm25 : d.fixedBm25;
            const dense = d.id === 'doc_postmortem' ? state.targetDense : d.fixedDense;
            const score = 1 / (k + bm25) + 1 / (k + dense);
            return { ...d, bm25, dense, score };
          });
          rows.sort((a, b) => b.score - a.score);

          q('kVal').textContent = String(k);
          q('bVal').textContent = `#${state.targetBm25}`;
          q('dVal').textContent = `#${state.targetDense}`;

          q('tbody').innerHTML = rows.map((r, i) => `
            <tr class="${r.id === 'doc_postmortem' ? 'lab-row-highlight' : ''}">
              <td class="mono-val">#${i + 1}</td>
              <td>${r.title}</td>
              <td class="mono-val">${r.bm25}</td>
              <td class="mono-val">${r.dense}</td>
              <td class="mono-val"><strong>${r.score.toFixed(5)}</strong></td>
            </tr>
          `).join('');

          const pos = rows.findIndex(r => r.id === 'doc_postmortem') + 1;
          q('note').textContent = k < 15
            ? `При малом k=${k} доминирует #1 место в одном ретривере (постмортем сейчас #${pos}). Это резко усиливает выбросы.`
            : `При классическом k=${k} RRF сглаживает ранги и награждает документы, которые стабильно высоко оценены обоими сигналами (постмортем сейчас #${pos}).`;
        }

        q('k').addEventListener('input', e => { state.k = parseInt(e.target.value, 10); recalc(); });
        q('b').addEventListener('input', e => { state.targetBm25 = parseInt(e.target.value, 10); recalc(); });
        q('d').addEventListener('input', e => { state.targetDense = parseInt(e.target.value, 10); recalc(); });
        recalc();
      },
    },

    '13-evals-and-benchmarks': {
      title: 'Лаборатория: pass@k против pass^k и бюджет CI-прогона',
      subtitle: 'Проверьте разницу между способностью решить задачу хотя бы раз (pass@k) и надёжностью решать её каждый раз (pass^k).',
      mount(container) {
        const state = { p: 80, k: 5, tasks: 100, cost: 0.08 };

        container.innerHTML = `
          <div class="lab-controls-grid">
            <label class="lab-field">
              <span>Точность одного прогона p: <strong class="mono-val" data-el="pVal">80%</strong></span>
              <input type="range" data-el="p" min="50" max="99" step="1" value="80">
            </label>
            <label class="lab-field">
              <span>Число прогонов k: <strong class="mono-val" data-el="kVal">5</strong></span>
              <input type="range" data-el="k" min="1" max="10" step="1" value="5">
            </label>
            <label class="lab-field">
              <span>Задач в сьюте N: <strong class="mono-val" data-el="nVal">100</strong></span>
              <input type="range" data-el="n" min="20" max="500" step="20" value="100">
            </label>
            <label class="lab-field">
              <span>Цена 1 прогона (USD): <strong class="mono-val" data-el="cVal">0.08</strong></span>
              <input type="range" data-el="c" min="0.02" max="0.50" step="0.02" value="0.08">
            </label>
          </div>
          <div class="lab-metrics">
            <div class="lab-metric">
              <div class="lab-metric-label">pass@k (хотя бы 1 успех)</div>
              <div class="lab-metric-value" data-el="passAt">-</div>
            </div>
            <div class="lab-metric">
              <div class="lab-metric-label">pass^k (все k успешны)</div>
              <div class="lab-metric-value" data-el="passHat">-</div>
            </div>
            <div class="lab-metric">
              <div class="lab-metric-label">Всего прогонов</div>
              <div class="lab-metric-value" data-el="runs">-</div>
            </div>
            <div class="lab-metric">
              <div class="lab-metric-label">Цена одного CI-запуска</div>
              <div class="lab-metric-value" data-el="totalCost">-</div>
            </div>
          </div>
          <div class="lab-bar-stack">
            <div class="lab-bar-wrap">
              <div class="lab-bar-legend">
                <span>pass@k (capability)</span>
                <strong data-el="atPct">-</strong>
              </div>
              <div class="lab-bar"><div class="lab-bar-seg seg-primary" data-el="atBar" style="width:99%"></div></div>
            </div>
            <div class="lab-bar-wrap">
              <div class="lab-bar-legend">
                <span>pass^k (production reliability)</span>
                <strong data-el="hatPct">-</strong>
              </div>
              <div class="lab-bar"><div class="lab-bar-seg seg-teal" data-el="hatBar" style="width:33%"></div></div>
            </div>
          </div>
          <p class="lab-note" data-el="note"></p>
        `;

        const q = name => container.querySelector(`[data-el="${name}"]`);

        function recalc() {
          const p = state.p / 100;
          const k = state.k;
          const passAt = (1 - Math.pow(1 - p, k)) * 100;
          const passHat = Math.pow(p, k) * 100;
          const runs = state.tasks * k;
          const totalCost = runs * state.cost;

          q('pVal').textContent = `${state.p}%`;
          q('kVal').textContent = String(k);
          q('nVal').textContent = String(state.tasks);
          q('cVal').textContent = state.cost.toFixed(2);
          q('passAt').textContent = `${passAt.toFixed(2)}%`;
          q('passHat').textContent = `${passHat.toFixed(1)}%`;
          q('runs').textContent = runs.toLocaleString('ru-RU');
          q('totalCost').textContent = `$${totalCost.toFixed(2)}`;
          q('atPct').textContent = `${passAt.toFixed(2)}%`;
          q('hatPct').textContent = `${passHat.toFixed(1)}%`;
          q('atBar').style.width = `${Math.max(2, passAt)}%`;
          const hb = q('hatBar');
          hb.style.width = `${Math.max(2, passHat)}%`;
          hb.className = `lab-bar-seg ${passHat >= 80 ? 'seg-teal' : passHat >= 50 ? 'seg-amber' : 'seg-red'}`;

          q('note').textContent = totalCost <= 5
            ? `Бюджет $${totalCost.toFixed(2)} подходит для регулярного PR-гейта. Следите за pass^k: пользователю важна стабильность, а не редкий удачный прогон.`
            : `Бюджет $${totalCost.toFixed(2)} за запуск лучше вынести в Nightly-регрессию, а в PR-гейте гонять быстрое ядро (например, 20-30 критичных задач с k=1 или k=2).`;
        }

        q('p').addEventListener('input', e => { state.p = parseInt(e.target.value, 10); recalc(); });
        q('k').addEventListener('input', e => { state.k = parseInt(e.target.value, 10); recalc(); });
        q('n').addEventListener('input', e => { state.tasks = parseInt(e.target.value, 10); recalc(); });
        q('c').addEventListener('input', e => { state.cost = parseFloat(e.target.value); recalc(); });
        recalc();
      },
    },
  };

  // Active-recall engineering self-check questions for chapters 01..19 (2 per chapter)
  const SELF_CHECKS = {
    '01-tokenization-and-context': [
      {
        q: 'Почему один и тот же запрос на русском языке часто стоит дороже и генерируется медленнее, чем на английском?',
        options: [
          'Потому что кириллица всегда кодируется в 4 байта UTF-8, а английский в 2 байта.',
          'Из-за более высокого token fertility: в словаре токенизатора меньше частых русских подслов, поэтому текст дробится на большее число токенов.',
          'Из-за отдельного encoder-блока для нелатинских алфавитов.',
        ],
        answer: 1,
        explain: 'В старых словарях (например, cl100k_base) русское слово часто распадается почти в 2.8x больше токенов, чем английское. В o200k_base разрыв заметно ниже.',
      },
      {
        q: 'Что происходит со стримингом UTF-8 ответов, если декодировать каждый пришедший токен изолированно?',
        options: [
          'Снижается качество генерации из-за сдвига позиций.',
          'Появляются символы замены (U+FFFD), если многобайтовая руна разрезана между двумя токенами.',
          'Автоматически сбрасывается KV-cache на стороне провайдера.',
        ],
        answer: 1,
        explain: 'BPE работает на уровне байтов, поэтому символ может быть разбит пополам. Для стриминга нужен инкрементальный буфер декодирования (incremental UTF-8 decoder).',
      },
    ],
    '02-transformer-architectures-moe': [
      {
        q: 'В чём главное преимущество DeepSeek MLA по сравнению с GQA для инференса на длинном контексте?',
        options: [
          'MLA полностью отказывается от RoPE и работает без позиционного кодирования.',
          'MLA сжимает ключи и значения в компактный латентный вектор в KV-кэше, радикально снижая расход VRAM на токен.',
          'MLA переносит вычисление attention на CPU.',
        ],
        answer: 1,
        explain: 'Вместо хранения полных матриц K и V на каждую голову MLA кэширует низкоранговый вектор (в DeepSeek-V3: 512 + 64 = 576 элементов на слой), что резко экономит память.',
      },
      {
        q: 'Почему модель Sparse MoE формата 671B total / 37B active требует много VRAM, несмотря на низкий FLOPs на токен?',
        options: [
          'Потому что все веса экспертов должны лежать в памяти GPU, чтобы роутер мог выбирать любые из них на каждом токене.',
          'Потому что размер KV-кэша умножается на общее число экспертов.',
          'Потому что роутер всегда считает градиенты во время инференса.',
        ],
        answer: 0,
        explain: 'Активные параметры определяют вычислительную цену одного шага и объём чтения весов на токен, но в VRAM нужно держать всех 256 экспертов.',
      },
    ],
    '03-gpu-hardware-and-flashattention': [
      {
        q: 'Какой главный эффект даёт FlashAttention по сравнению с наивным вычислением attention?',
        options: [
          'Уменьшает асимптотику FLOPs с O(N^2) до O(N).',
          'Вычисляет attention блоками (tiling) в быстрой SRAM с online softmax, убирая запись/чтение матрицы N x N в медленную HBM.',
          'Заменяет матричное умножение на побитовые сдвиги.',
        ],
        answer: 1,
        explain: 'FlashAttention даже немного увеличивает FLOPs (за счёт recomputation), но резко снижает трафик в HBM, поэтому в memory-bound режиме работает в разы быстрее.',
      },
      {
        q: 'Как называется порог, разделяющий compute-bound и memory-bound режимы на Roofline-диаграмме GPU?',
        options: [
          'Occupancy Ratio.',
          'Arithmetic Intensity (FLOPs на 1 байт трафика HBM).',
          'Wave Quantization Limit.',
        ],
        answer: 1,
        explain: 'Для H100 BF16 точка перегиба составляет около 295 FLOP/byte. Если операция делает меньше вычислений на байт памяти, она упирается в пропускную способность HBM.',
      },
    ],
    '04-pretraining-scaling-and-data': [
      {
        q: 'Почему современные компактные модели (например, Llama 3 8B) обучают на ~15T токенов, хотя по Chinchilla оптимальнее около 160B?',
        options: [
          'Потому что формула Chinchilla не работает для моделей меньше 70B.',
          'Из-за inference-optimal over-training: выгоднее один раз переплатить за претрейн, чтобы потом миллионы раз обслуживать дешёвую и сильную 8B-модель.',
          'Потому что меньший объём токенов вызывает крах оптимизатора AdamW.',
        ],
        answer: 1,
        explain: 'Chinchilla минимизирует стоимость обучения при фиксированном FLOPs-бюджете, а продакшн-команды минимизируют суммарную стоимость инференса за весь срок жизни модели.',
      },
      {
        q: 'Какой тип параллелизма сильнее всего страдает от падения скорости при выходе за пределы одного узла (NVLink)?',
        options: [
          'Data Parallelism с градиентной аккумуляцией.',
          'Tensor Parallelism, потому что All-Reduce выполняется на каждом слое внутри forward/backward.',
          'Дедупликация данных через MinHash LSH.',
        ],
        answer: 1,
        explain: 'Tensor Parallelism требует сверхнизкой задержки и огромной полосы на каждом трансформер-блоке, поэтому его обычно держат внутри одного сервера (NVLink).',
      },
    ],
    '05-inference-kv-cache-and-serving': [
      {
        q: 'Почему фаза prefill и фаза decode имеют принципиально разные узкие места?',
        options: [
          'Prefill параллельно обрабатывает весь промпт (compute-bound, определяет TTFT), а decode генерирует по одному токену с чтением весов и KV-кэша (memory-bound, определяет TPOT).',
          'Prefill всегда работает на CPU, а decode на GPU.',
          'В фазе decode не используется KV-cache.',
        ],
        answer: 0,
        explain: 'На одном запросе decode читает все активные веса модели ради генерации единственного токена, поэтому критически важен батчинг и квантизация.',
      },
      {
        q: 'Почему для агентов с длинным неизменным системным промптом Prefix Caching / RadixAttention даёт огромный выигрыш?',
        options: [
          'Он позволяет не передавать JSON-схему инструментов в сеть.',
          'Он переиспользует уже посчитанные блоки KV-кэша общего префикса между ходами и запросами, резко снижая TTFT и цену prefill.',
          'Он сжимает выходные токены в 4 раза.',
        ],
        answer: 1,
        explain: 'Любое изменение в начале системного промпта (например, текущая дата до секунды) инвалидирует префикс и уничтожает попадания в кэш.',
      },
    ],
    '06-post-training-and-reasoning-rl': [
      {
        q: 'Какой главный недостаток классического RLHF/PPO убирает связка RLVR + GRPO?',
        options: [
          'Отпадает необходимость в верификаторах (тестах/компиляторах).',
          'Не нужны отдельная reward-модель и critic-модель: награда вычисляется детерминированно (код/математика), а baseline берётся как среднее по группе ответов.',
          'Модель перестаёт нуждаться в этапе SFT и претрейне.',
        ],
        answer: 1,
        explain: 'GRPO сравнивает группу ответов на один запрос между собой, снижая расход памяти на critic, а проверяемые награды (RLVR) резко уменьшают reward hacking.',
      },
      {
        q: 'В чём разница между sequential и parallel test-time compute scaling?',
        options: [
          'Sequential увеличивает длину цепочки рассуждений одного ответа (thinking tokens), а parallel генерирует N кандидатов и выбирает лучший через верификатор или голосование.',
          'Sequential работает только для картинок, parallel только для текста.',
          'Это два названия одного и того же hyper-parameter temperature.',
        ],
        answer: 0,
        explain: 'Sequential-режим хорошо подходит для глубоких пошаговых задач, parallel (Best-of-N) выигрывает там, где есть дешёвый автоматический тест или верификатор.',
      },
    ],
    '07-compound-ai-and-agent-loop': [
      {
        q: 'Когда правильнее выбрать детерминированный workflow вместо автономного цикла агента?',
        options: [
          'Когда шаги и ветвления заранее известны, требуется предсказуемая задержка/стоимость и строгие гарантии выполнения.',
          'Только когда задача не помещается в контекстное окно.',
          'Никогда: автономный цикл всегда быстрее и дешевле.',
        ],
        answer: 0,
        explain: 'Workflow (chaining, routing, parallelization) даёт стабильную стоимость и простое тестирование. Автономия оправдана, когда число и порядок шагов нельзя предсказать заранее.',
      },
      {
        q: 'Что является обязательным элементом надёжного agent loop в продакшне?',
        options: [
          'Минимум 5 разных субагентов на каждый запрос.',
          'Жёсткие лимиты шагов/бюджета, явные условия остановки, структурный возврат ошибок инструментов в контекст и валидация перед вызовом.',
          'Запрет на логирование вызовов инструментов ради скорости.',
        ],
        answer: 1,
        explain: 'Без stop conditions и ограничений агент может бесконечно повторять ошибочный вызов и сжечь весь бюджет токенов.',
      },
    ],
    '08-production-rag': [
      {
        q: 'Зачем нужен Hybrid Search (BM25 + Dense vectors), если эмбеддинги уже понимают смысл текста?',
        options: [
          'BM25 дешевле, но всегда хуже по качеству.',
          'Плотные векторы часто промахиваются по точным идентификаторам (коды ошибок, артикулы, имена функций), где лексический BM25 остаётся непревзойдённым.',
          'Без BM25 невозможно использовать HNSW-индекс.',
        ],
        answer: 1,
        explain: 'Для бэкенд-документации и инцидент-трекеров сочетание точного совпадения (BM25) и семантики (dense) через RRF даёт заметно более высокий recall.',
      },
      {
        q: 'Почему проверку прав доступа (ACL) необходимо делать на этапе фильтрации поиска (pre-filtering), а не после генерации?',
        options: [
          'Чтобы сэкономить время на загрузке шрифтов.',
          'Иначе закрытые документы попадут в контекст LLM и модель может пересказать секрет пользователю без прав.',
          'Потому что reranker не принимает метаданные.',
        ],
        answer: 1,
        explain: 'Пост-фильтрация на уровне ответа не защищает от утечки через перефразирование или косвенные выводы внутри ответа.',
      },
    ],
    '09-tool-use-and-mcp': [
      {
        q: 'Почему плохой практикой считается прямой импорт 100 сырых REST-эндпоинтов в качестве MCP-инструментов?',
        options: [
          'MCP поддерживает максимум 10 инструментов на сервер.',
          'Схемы раздувают контекст, модель путается в похожих эндпоинтах и тратит лишние ходы на склейку низкоуровневых ответов.',
          'REST-эндпоинты нельзя вызывать из Python.',
        ],
        answer: 1,
        explain: 'Хорошие инструменты для агента проектируются вокруг задач (intent-level), имеют понятные схемы, пагинацию/обрезку вывода и информативные сообщения об ошибках.',
      },
      {
        q: 'Какой главный риск несут необработанные гигантские ответы инструментов (например, дамп 5000 строк логов)?',
        options: [
          'Они мгновенно забивают контекстное окно, вызывают context rot и увеличивают цену каждого последующего шага цикла.',
          'Они отключают TLS на транспорте Streamable HTTP.',
          'Они автоматически переводят модель в режим temperature = 0.',
        ],
        answer: 0,
        explain: 'Сырые ответы нужно ограничивать по размеру на стороне инструмента (пагинация, фильтры, head/tail truncation) с подсказкой, как запросить нужный фрагмент.',
      },
    ],
    '10-context-engineering-and-patterns': [
      {
        q: 'В чём суть паттерна Observation Masking в длинных агентных сессиях?',
        options: [
          'Полное удаление системного промпта после третьего шага.',
          'Замена устаревших крупных выводов инструментов короткими заглушками/ссылками при сохранении логики действий и рассуждений.',
          'Шифрование пользовательского сообщения в Base64.',
        ],
        answer: 1,
        explain: 'Наблюдения от инструментов часто составляют львиную долю токенов, но устаревают быстрее всего. Маскирование снижает расходы и шум без потерь, свойственных агрессивной суммаризации.',
      },
      {
        q: 'Чем CodeAct отличается от классических JSON tool calls в ReAct?',
        options: [
          'Агент пишет исполняемый код (например, Python), который может в одном ходе вызывать циклы, фильтры и несколько операций с данными.',
          'CodeAct работает без LLM.',
          'CodeAct не поддерживает передачу аргументов.',
        ],
        answer: 0,
        explain: 'Композиция шагов в коде экономит раунд-трипы к LLM и особенно сильна при обработке таблиц, логов и массовых правок (но требует жёсткой песочницы).',
      },
    ],
    '11-agent-memory-architectures': [
      {
        q: 'Какой тип памяти по таксономии CoALA хранит переиспользуемые процедуры и алгоритмы работы (например, runbook или skill)?',
        options: [
          'Episodic memory.',
          'Procedural memory.',
          'Working memory.',
        ],
        answer: 1,
        explain: 'Working держит текущий контекст, Episodic хранит историю прошлых событий/взаимодействий, Semantic хранит факты о мире, а Procedural фиксирует «как делать» (код, инструкции, skills).',
      },
      {
        q: 'Что такое угроза memory poisoning в агентах с долговременной памятью?',
        options: [
          'Переполнение векторов float16 в базе.',
          'Закрепление prompt injection или ложного факта в долговременной памяти, который затем отравляет будущие сессии пользователя.',
          'Удаление старых записей по TTL.',
        ],
        answer: 1,
        explain: 'Недоверенный внешний контент нельзя напрямую промоутить в доверенную семантическую память: нужны уровни доверия (trust level), карантин и проверка источников.',
      },
    ],
    '12-multi-agent-and-orchestration': [
      {
        q: 'Почему добавление нескольких агентов часто ухудшает результат на строго последовательных задачах?',
        options: [
          'Из-за накладных расходов на координацию, потерь контекста при handoffs, мультипликации токенов и накопления ошибок.',
          'Потому что современные модели не умеют читать чужие сообщения.',
          'Потому что git worktree не поддерживает параллельные ветки.',
        ],
        answer: 0,
        explain: 'Мультиагентность окупается на параллелизуемых подзадачах, при изоляции шумного контекста (исследователи) и при разделении прав/моделей (планировщик + исполнитель + ревьюер).',
      },
      {
        q: 'Какую инженерную проблему решает Temporal в агентных пайплайнах?',
        options: [
          'Увеличивает максимальный контекст модели до 10M токенов.',
          'Обеспечивает durable execution: сохранение состояния, переживание рестартов воркеров, идемпотентные retry и долгое ожидание сигналов (HITL) без потери прогресса.',
          'Заменяет BM25-поиск внутри векторной базы.',
        ],
        answer: 1,
        explain: 'Когда агент работает минуты или часы и ждёт подтверждения человека, durable workflow отделяет бизнес-логику от сбоев сети, API-лимитов и деплоев.',
      },
    ],
    '13-evals-and-benchmarks': [
      {
        q: 'Агент успешно решает задачу в 80% отдельных запусков. Что примерно покажет метрика pass^5 (все 5 из 5 успешны)?',
        options: [
          'Около 99.97%.',
          'Около 80%.',
          'Около 32.8%.',
        ],
        answer: 2,
        explain: '0.8^5 = 0.32768 (32.8%). Именно поэтому для продакшн-надёжности критичен pass^k, а не только высокий pass@k.',
      },
      {
        q: 'Как снизить position bias при оценке ответов методом pairwise LLM-as-Judge?',
        options: [
          'Всегда ставить нового кандидата первым в промпте.',
          'Прогонять пару в обоих порядках (A,B и B,A) и учитывать только согласованный выбор (или отдавать ничью при расхождении).',
          'Поднять температуру судьи до 1.5.',
        ],
        answer: 1,
        explain: 'Судьи часто предпочитают первый (или последний) вариант независимо от качества; swap-тестирование отсекает этот артефакт.',
      },
    ],
    '14-data-flywheels-and-optimization': [
      {
        q: 'С чего лучше начинать оптимизацию качества агента, если eval-сьют уже показывает сбои?',
        options: [
          'Сразу запускать полный RL-тренинг весов базовой модели.',
          'С ручного разбора трейсов ошибок (error analysis), улучшения контекста/инструментов и оптимизации промптов (например, MIPROv2 или GEPA).',
          'С генерации миллиона случайных синтетических диалогов без фильтрации.',
        ],
        answer: 1,
        explain: 'Большая часть ранних багов уходит за счёт исправления инструментов, данных и промптов за часы, а дообучение весов оправдано позже при стабильном потоке проверенных трейсов.',
      },
      {
        q: 'Какой главный риск возникает, если бесконечно подгонять промпт под маленький фиксированный набор eval-задач?',
        options: [
          'Overfitting к бенчмарку (закон Гудхарта): скор растёт, а качество на реальных новых запросах падает.',
          'Модель теряет способность отвечать в JSON.',
          'Увеличивается размер контейнера Docker.',
        ],
        answer: 0,
        explain: 'Всегда держите отложенный (holdout) сплит и регулярно пополняйте eval-сьют свежими продакшн-кейсами.',
      },
    ],
    '15-agent-security-and-guardrails': [
      {
        q: 'Какие три условия образуют «смертельную триаду» (Lethal Trifecta) рисков безопасности агента?',
        options: [
          'Большой контекст, высокая температура и отсутствие стриминга.',
          'Доступ к приватным данным + чтение недоверенного внешнего контента + канал внешней коммуникации/эксфильтрации.',
          'Docker, Kubernetes и Prometheus.',
        ],
        answer: 1,
        explain: 'Если все три условия активны одновременно, indirect prompt injection может заставить агента прочитать секрет и отправить его наружу через разрешённый инструмент.',
      },
      {
        q: 'Почему запрет опасных действий только в системном промпте не считается надёжной защитой?',
        options: [
          'Потому что системный промпт не передаётся в API.',
          'Потому что инструкции и недоверенные данные делят один канал токенов; защита для необратимых действий должна жить в детерминированном Policy Gate и песочнице вне LLM.',
          'Потому что модели игнорируют любой текст короче 50 строк.',
        ],
        answer: 1,
        explain: 'Аутентификация, tenant_id, allowlist доменов, бюджет и подтверждение человека (HITL) должны проверяться кодом middleware, а не добросовестностью модели.',
      },
    ],
    '16-coding-agents-under-the-hood': [
      {
        q: 'Почему инструмент точечной замены (edit / search-replace) обычно лучше полной перезаписи файла (write)?',
        options: [
          'Он генерирует меньше выходных токенов, снижает риск случайно потерять соседний код и позволяет сразу проверить уникальность якоря и синтаксис.',
          'Потому что LLM технически не умеют писать больше 100 строк.',
          'Потому что полная перезапись отключает git diff.',
        ],
        answer: 0,
        explain: 'Компактный edit ускоряет ответ, экономит бюджет и облегчает проверку ошибок (например, через AST-линтер сразу после правки).',
      },
      {
        q: 'Что означает понятие HarnessTax в разработке coding-агентов?',
        options: [
          'Налог на покупку GPU-серверов.',
          'Заметный разброс качества одной и той же модели в зависимости от обвязки (формат ошибок, инструменты, лимиты вывода, работа с файлами и контекстом).',
          'Лицензионные сборы за использование Git.',
        ],
        answer: 1,
        explain: 'Улучшение интерфейса между моделью и средой (ACI) часто даёт прирост, сопоставимый с переходом на более сильную модель.',
      },
    ],
    '17-specs-skills-and-customization': [
      {
        q: 'В чём главное преимущество progressive disclosure в Agent Skills (SKILL.md + scripts)?',
        options: [
          'Агент всегда держит в контексте только короткие метаданные скилла и подгружает подробную инструкцию лишь по требованию, не раздувая каждый запрос.',
          'Скиллы автоматически переписывают веса модели.',
          'Скиллы позволяют не запускать тесты.',
        ],
        answer: 0,
        explain: 'При десятках рабочих сценариев это экономит тысячи входных токенов на каждом шаге по сравнению с постоянной загрузкой всех инструкций и схем в системный промпт.',
      },
      {
        q: 'Когда стоит выбрать hook (например, PostToolUse / PreToolUse) вместо текстового правила в AGENTS.md?',
        options: [
          'Для стилистических пожеланий, где возможны исключения.',
          'Для критичных проверок, которые должны срабатывать детерминированно всегда (форматер, линт, запрет опасных команд, таргетированные тесты).',
          'Только когда в проекте нет CI.',
        ],
        answer: 1,
        explain: 'Текстовое правило модель может забыть в длинном контексте; hook выполняется harness-ом гарантированно.',
      },
    ],
    '18-agent-ready-repos-and-code-review': [
      {
        q: 'Какой признак сильнее всего ускоряет и стабилизирует работу coding-агента в репозитории?',
        options: [
          'Подробная история коммитов за последние 10 лет в README.',
          'Быстрые детерминированные локальные команды сборки, строгой типизации, линта и тестов с паритетом относительно CI.',
          'Полное отсутствие статических проверок, чтобы агент не спотыкался об ошибки.',
        ],
        answer: 1,
        explain: 'Агенту нужна мгновенная и точная обратная связь: типы, линтер и быстрые тесты превращают галлюцинацию в исправимую ошибку ещё до открытия PR.',
      },
      {
        q: 'Что AI code review систематически пропускает хуже, чем конкретные локальные баги?',
        options: [
          'Опечатки в null-проверках и незакрытые ресурсы.',
          'Соответствие продуктовому замыслу, долгосрочную связанность модулей и неявные доменные инварианты за пределами диффа.',
          'Нарушения синтаксиса SQL.',
        ],
        answer: 1,
        explain: 'Поэтому эффективный процесс строит слоистое ревью: агенты ловят рутинные дефекты и дрейф контрактов, а человек фокусируется на архитектуре, рисках и смысле изменений.',
      },
    ],
    // Beginner edition self-checks (zero code, plain Russian)
    'b01-how-ai-reads-and-guesses': [
      {
        q: 'Почему ИИ иногда ошибается, когда нужно посчитать буквы в русском слове вроде «клубника»?',
        options: [
          'Он намеренно путает пользователя.',
          'Он читает текст не отдельными буквами, а кусочками-токенами (слогами и частями слов), поэтому не видит буквы по одной.',
          'Русский язык заблокирован в настройках по умолчанию.',
        ],
        answer: 1,
        explain: 'Для ИИ слово состоит из нескольких цельных кубиков-токенов, а не из списка отдельных букв. Чтобы считать точно, нужен дополнительный инструмент или проверка.',
      },
      {
        q: 'Что такое «галлюцинация» ИИ на простом языке?',
        options: [
          'Сбой электропитания в дата-центре.',
          'Правдоподобная выдумка: модель подбирает красиво звучащее продолжение текста вместо честного «я не знаю».',
          'Обычная опечатка в слове.',
        ],
        answer: 1,
        explain: 'ИИ обучался писать убедительный и связный текст, поэтому при нехватке фактов он может уверенно «додумать» деталь, похожую на правду.',
      },
    ],
    'b02-memory-and-desk': [
      {
        q: 'Почему в очень длинной переписке ИИ чаще всего «забывает» именно детали из середины диалога?',
        options: [
          'Начало и конец «рабочего стола» заметнее, а бумаги в середине стопки теряются из поля зрения.',
          'ИИ специально удаляет сообщения через каждые 10 минут.',
          'В середине диалога отключается русский язык.',
        ],
        answer: 0,
        explain: 'Эффект потери середины возникает, даже если старые сообщения ещё не выпали за предел окна. Поэтому важное лучше выносить в короткий свежий бриф.',
      },
      {
        q: 'Когда лучше включить режим «подумать с черновиком» вместо мгновенного ответа?',
        options: [
          'Чтобы просто перефразировать одно короткое письмо.',
          'Когда нужна многошаговая логика, сравнение вариантов, план проекта или поиск подвоха в условиях задачи.',
          'Когда нужен максимально быстрый ответ за 1 секунду.',
        ],
        answer: 1,
        explain: 'Черновик рассуждений помогает модели проверять себя по шагам, но занимает больше времени и стоит дороже.',
      },
    ],
    'b03-chat-vs-workflow-vs-agent': [
      {
        q: 'Если каждый шаг помощника срабатывает удачно в 9 случаях из 10, насколько часто удастся цепочка из 10 шагов подряд?',
        options: [
          'Примерно в 90 случаях из 100.',
          'Примерно в 35 случаях из 100.',
          'Всегда в 100 случаях из 100.',
        ],
        answer: 1,
        explain: 'Небольшие ошибки на каждом шаге перемножаются, поэтому длинные самостоятельные цепочки без проверок быстро теряют надёжность.',
      },
      {
        q: 'Когда лучше выбрать обычный конвейер (постоянный сценарий) вместо самостоятельного агента?',
        options: [
          'Когда порядок шагов заранее понятен, повторяется каждый день и важна предсказуемость по времени и цене.',
          'Только когда вообще нет примеров задачи.',
          'Никогда: агент всегда проще и дешевле.',
        ],
        answer: 0,
        explain: 'Если задачу можно описать чётким рецептом «шаг 1, шаг 2, шаг 3», жёсткий сценарий работает надёжнее и выгоднее.',
      },
    ],
    'b04-rag-open-book-exam': [
      {
        q: 'Почему компании обычно не «переучивают» ИИ на всех своих внутренних документах каждый день?',
        options: [
          'Потому что PDF-файлы нельзя читать на компьютерах.',
          'Это дорого, документы быстро устаревают, а ещё невозможно надёжно скрыть закрытый файл от человека без доступа.',
          'Потому что ИИ запоминает только короткие сказки.',
        ],
        answer: 1,
        explain: 'Гораздо практичнее подход «экзамен с открытой книгой»: перед ответом умный поиск находит нужные свежие страницы с учётом прав доступа.',
      },
      {
        q: 'Зачем сочетать поиск по точным словам и поиск по смыслу?',
        options: [
          'Чтобы искусственно замедлить работу.',
          'Поиск по смыслу ловит перефразированные вопросы, а поиск по точным словам не теряет номера договоров, артикулы и конкретные формулировки.',
          'Поиск по смыслу работает только на английском.',
        ],
        answer: 1,
        explain: 'Вместе оба способа дают заметно более полный список нужных страниц для ответа со ссылками.',
      },
    ],
    'b05-tools-and-mcp': [
      {
        q: 'С какой бытовой вещью проще всего сравнить стандарт MCP?',
        options: [
          'С обычным бумажным конвертом.',
          'С универсальным кабелем-переходником, через который помощник подключается к почте, календарю, документам и CRM по единому правилу.',
          'Со словарём иностранных слов.',
        ],
        answer: 1,
        explain: 'Вместо десятка разных самодельных подключений появляется один понятный стандарт, который работает с разными программами.',
      },
      {
        q: 'Почему дать помощнику 5 понятных действий лучше, чем 100 мелких кнопок?',
        options: [
          'Он меньше путается в выборе нужного действия, быстрее отвечает и реже допускает ошибки.',
          'Пять кнопок работают без интернета.',
          'Помощник не умеет нажимать больше пяти кнопок.',
        ],
        answer: 0,
        explain: 'Чёткие и крупные действия вроде «найти заказ» работают гораздо надёжнее, чем пульт управления со множеством похожих переключателей.',
      },
    ],
    'b06-prompting-and-specs': [
      {
        q: 'Какие пять частей помогают получить хороший результат с первого раза?',
        options: [
          'Вежливость, смайлики, заглавные буквы, спешка и длинный монолог.',
          'Контекст и роль, конкретная цель, ограничения, формат ответа и 1-2 примера.',
          'Только одно короткое слово «сделай».',
        ],
        answer: 1,
        explain: 'Представьте, что объясняете задачу умному новому коллеге: чем яснее рамки и пример результата, тем меньше переделок.',
      },
      {
        q: 'Зачем сохранять повторяющиеся правила команды в отдельную памятку проекта?',
        options: [
          'Чтобы не копировать один и тот же контекст и требования в каждый новый чат вручную.',
          'Чтобы запретить коллегам задавать вопросы.',
          'Чтобы ответы всегда были длиннее в три раза.',
        ],
        answer: 0,
        explain: 'Памятка с тоном, правилами и чек-листом держит стабильное качество и экономит время всей команды.',
      },
    ],
    'b07-quality-evals-and-safety': [
      {
        q: 'Если помощник справляется хорошо в 8 случаях из 10, каков шанс пройти 5 одинаковых проверок подряд без единой осечки?',
        options: [
          'Около 80 из 100.',
          'Около 33 из 100.',
          'Около 99 из 100.',
        ],
        answer: 1,
        explain: 'Для разового черновика 80% звучит неплохо, но в потоке из 5 шагов подряд без сбоя пройдёт лишь около трети попыток.',
      },
      {
        q: 'Что такое «скрытая записка» (подмена инструкций через внешнее письмо или резюме)?',
        options: [
          'Обычный спам, который не влияет на помощника.',
          'Вредоносная просьба внутри чужого текста, которую ИИ может ошибочно принять за ваш приказ и выполнить опасное действие.',
          'Случайно удалённое сообщение в чате.',
        ],
        answer: 1,
        explain: 'Поскольку помощник не всегда отличает чужой текст от команды руководителя, необратимые действия (отправка писем, удаление, возврат денег) всегда должны требовать подтверждения человека.',
      },
    ],
    'b08-working-with-ai-teams': [
      {
        q: 'Почему правило «покажи подтверждение» так важно для фоновых ИИ-помощников?',
        options: [
          'Без проверки фактов, ссылок и черновиков команда утонет в просмотре сырых ошибок вместо экономии времени.',
          'Чтобы помощник никогда не завершал работу.',
          'Потому что иначе нельзя открыть документ.',
        ],
        answer: 0,
        explain: 'Главное ограничение команды это внимание людей. Хороший помощник приносит уже проверенный черновик с опорой на источники.',
      },
      {
        q: 'Какая роль надёжно остаётся за человеком, даже когда черновики создаются за секунды?',
        options: [
          'Механическое перепечатывание таблиц.',
          'Выбор правильной задачи, понимание живых людей, вкус к качеству и личная ответственность за итоговое решение.',
          'Пересчёт одинаковых строк вручную.',
        ],
        answer: 1,
        explain: 'ИИ ускоряет подготовку вариантов, но определять, что действительно нужно пользователям и бизнесу, остаётся работой человека.',
      },
    ],
    // Practitioner edition self-checks (deep conceptual, zero code, zero em dashes)
    'p01-tokens-attention-and-scaling': [
      {
        q: 'Почему один и тот же по смыслу документ на русском языке обычно обходится дороже и быстрее заполняет контекст, чем на английском?',
        options: [
          'Русские тексты намеренно замедляются настройками провайдера.',
          'Русские слова чаще дробятся на 1.5-2.5 раза больше кусочков-токенов, чем английские аналоги.',
          'Для русского языка отключается механизм внимания.',
        ],
        answer: 1,
        explain: 'Больше токенов означает одновременно меньший полезный объём окна, выше расход бюджета и больше времени на обработку.',
      },
      {
        q: 'Почему удвоение длины входного документа заметно тяжелее нагружает механизм внимания модели?',
        options: [
          'Потому что каждому токену нужно сопоставить себя с остальными, поэтому число связей растёт примерно как квадрат длины (примерно в 4 раза при удвоении).',
          'Потому что модель перечитывает документ строго по одной букве с паузами.',
          'Потому что длина текста влияет только на скорость печати ответа.',
        ],
        answer: 0,
        explain: 'Длинные документы дают квадратичный рост вычислений на этапе чтения и увеличивают риск распыления внимания на шум.',
      },
    ],
    'p02-training-posttraining-and-reasoning': [
      {
        q: 'Почему этап настройки диалога (post-training) делает модель не только вежливой и полезной, но иногда склонной к поддакиванию?',
        options: [
          'Модель запоминает только комплименты из интернета.',
          'При обучении на оценках людей приятные и соглашающиеся ответы часто получают более высокий балл, даже если пользователь ошибается.',
          'Поддакивание включается при низкой температуре.',
        ],
        answer: 1,
        explain: 'Если в вопросе прямо подтолкнуть модель к своей идее, она склонна поддержать её вместо критики. Помогает нейтральная формулировка и запрос на разбор рисков.',
      },
      {
        q: 'За что на практике вы платите, выбирая модель-мыслитель (reasoning) для сложной аналитики?',
        options: [
          'За большее время ожидания и дополнительные скрытые токены черновых рассуждений перед итоговым ответом.',
          'За постоянный доступ к закрытым базам данных компании.',
          'За полную гарантию отсутствия ошибок на любых вопросах.',
        ],
        answer: 0,
        explain: 'Внутренний черновик заметно снижает логические ошибки в многошаговых задачах, но на простых запросах неоправданно замедляет работу и раздувает счёт.',
      },
    ],
    'p03-latency-memory-and-unit-economics': [
      {
        q: 'Какая фаза ответа модели определяет задержку до появления первого слова (TTFT)?',
        options: [
          'Последовательное написание ответа (decode).',
          'Параллельное чтение всего входного запроса и документов (prefill).',
          'Сохранение текста в браузер пользователя.',
        ],
        answer: 1,
        explain: 'Чем больше входных правил и документов нужно прочитать до старта генерации, тем дольше пользователь ждёт самое первое слово.',
      },
      {
        q: 'За счёт чего Prompt Caching способен сэкономить до 80-90% стоимости входных токенов на повторяющихся задачах?',
        options: [
          'Он автоматически удаляет половину документов из запроса.',
          'Он переиспользует уже обработанную неизменную часть запроса (правила, инструкции, базовый справочник) вместо повторного чтения на каждом вызове.',
          'Он переключает задачу на более слабую модель без предупреждения.',
        ],
        answer: 1,
        explain: 'Чтобы кэш срабатывал, неизменные правила и справочные блоки должны стоять в самом начале запроса и не меняться от шага к шагу.',
      },
    ],
    'p04-compound-systems-and-agent-loop': [
      {
        q: 'Какова примерно итоговая надёжность цепочки из 10 шагов, если каждый шаг срабатывает в 90% случаев?',
        options: [
          'Около 90%.',
          'Около 35%.',
          'Около 82%.',
        ],
        answer: 1,
        explain: 'Вероятности успеха перемножаются: 0.9 в 10-й степени равно примерно 0.349 (35%). Для 82% на десяти шагах нужно уже около 98% надёжности на каждом шаге.',
      },
      {
        q: 'Зачем оборачивать вероятностный цикл агента в жёсткие рамки (harness)?',
        options: [
          'Чтобы запретить агенту использовать какие-либо данные.',
          'Чтобы задать потолок шагов и бюджета, проверку формата и обязательную остановку с передачей человеку при сбое.',
          'Чтобы агент всегда выбирал самую дорогую модель.',
        ],
        answer: 1,
        explain: 'Внешний контур контроля не даёт модели зациклиться, сжечь бюджет или выполнить невалидное действие.',
      },
    ],
    'p05-rag-chunking-and-agentic-search': [
      {
        q: 'Почему в рабочей базе знаний гибридный поиск лучше одного только поиска по смыслу?',
        options: [
          'Он объединяет понимание синонимов с точным совпадением кодов, артикулов, дат и номеров договоров.',
          'Он позволяет вообще не обновлять устаревшие документы.',
          'Он полностью исключает необходимость проверки прав доступа.',
        ],
        answer: 0,
        explain: 'Поиск по смыслу силён в перефразировках, а точный поиск по ключевым словам страхует от промахов на редких терминах и идентификаторах.',
      },
      {
        q: 'На каком этапе необходимо учитывать права доступа сотрудника к документам в RAG?',
        options: [
          'До передачи найденных фрагментов в модель (на этапе фильтрации поиска).',
          'Только после того, как модель уже написала ответ пользователю.',
          'Права не нужны, если попросить модель «не говорить секреты».',
        ],
        answer: 0,
        explain: 'Если закрытый документ попадёт в контекст, модель может выдать его суть через пересказ или косвенные выводы.',
      },
    ],
    'p06-tools-and-mcp-architecture': [
      {
        q: 'Во сколько стандартных подключений превращаются 30 отдельных связок «5 помощников × 6 сервисов» при переходе на общий стандарт MCP?',
        options: [
          'В 11 подключений (5 + 6).',
          'В 60 подключений.',
          'В 1 подключение на всю компанию.',
        ],
        answer: 0,
        explain: 'Вместо отдельной связки для каждой пары каждый помощник подключается по единому стандарту один раз, и каждый сервис публикует один общий вход.',
      },
      {
        q: 'Как выглядят четыре разумных уровня прав для инструментов агента?',
        options: [
          'Сразу полный доступ ко всему без логов.',
          'Только чтение, черновик, обратимое действие и необратимое действие с обязательным подтверждением человека.',
          'Запрет на чтение любых рабочих файлов.',
        ],
        answer: 1,
        explain: 'Разделение по обратимости и цене ошибки позволяет безопасно расширять автоматизацию и фиксировать аудит каждого действия.',
      },
    ],
    'p07-context-engineering-and-memory': [
      {
        q: 'Что такое «отравление контекста» в длинной сессии агента?',
        options: [
          'Слишком короткий запрос пользователя.',
          'Ситуация, когда ранняя ошибочная догадка попадает в историю и затем переиспользуется моделью как проверенный факт.',
          'Переход с тёмной темы интерфейса на светлую.',
        ],
        answer: 1,
        explain: 'Чтобы избежать накопления ошибок, важные факты фиксируют отдельно от черновиков и периодически собирают чистую выжимку на новом рабочем столе.',
      },
      {
        q: 'Какие четыре рычага включает Context Engineering?',
        options: [
          'Запись во внешние заметки, точечный отбор данных, сжатие в чистую выжимку и изоляция подзадач.',
          'Удвоение числа восклицательных знаков и повторов в вопросе.',
          'Загрузка всего архива компании в каждый запрос.',
        ],
        answer: 0,
        explain: 'Управление содержимым окна на каждом шаге гораздо эффективнее попыток «уговорить» модель идеальной формулировкой.',
      },
    ],
    'p08-multi-agent-patterns-and-coordination': [
      {
        q: 'Почему команда из пяти спорящих агентов часто проигрывает одному сфокусированному помощнику?',
        options: [
          'Из-за эффекта «испорченного телефона» при передаче контекста, потери нюансов и 3-10-кратного роста расхода токенов на дублирование истории.',
          'Потому что два агента не могут работать одновременно.',
          'Потому что каждый агент автоматически теряет доступ к интернету.',
        ],
        answer: 0,
        explain: 'Делить роли стоит ради параллельной работы по независимым источникам или свежего взгляда проверяющего, передавая компактные факты со ссылками.',
      },
      {
        q: 'Что лучше всего передавать от агента-исследователя к агенту-редактору?',
        options: [
          'Всю сырую историю его переписки и неудачных попыток.',
          'Компактную сводку проверенных фактов со ссылками на источники и перечень открытых вопросов.',
          'Только итоговый вывод без каких-либо источников.',
        ],
        answer: 1,
        explain: 'Чистый бриф с доказательствами экономит бюджет и не переносит шумный контекст на следующий этап.',
      },
    ],
    'p09-evals-and-reliability-engineering': [
      {
        q: 'Один запуск помощника успешен в 75% случаев. Что примерно означает вероятность успеха всех 3 запусков подряд (стабильность)?',
        options: [
          'Около 98.4%.',
          'Около 42.2%.',
          'Около 75%.',
        ],
        answer: 1,
        explain: 'Вероятность хотя бы одной удачи из 3 попыток высока (около 98.4%, полезно для поиска идей), но три безошибочных запуска подряд случатся лишь примерно в 42.2% случаев.',
      },
      {
        q: 'Зачем менять местами варианты А и Б при парной оценке с помощью LLM-as-a-Judge?',
        options: [
          'Чтобы убрать смещение проверяющей модели в пользу первого показанного варианта.',
          'Чтобы гарантированно выбрать более длинный ответ.',
          'Чтобы отказаться от ручной выборочной проверки.',
        ],
        answer: 0,
        explain: 'Двойной прогон в обоих порядках отсеивает случайные предпочтения позиции и повышает доверие к оценке.',
      },
    ],
    'p10-agent-security-and-governance': [
      {
        q: 'Какой принцип разрушает «смертельную троицу» рисков безопасности агента?',
        options: [
          'Увеличить максимальный объём контекста.',
          'Убрать хотя бы одно из трёх условий: доступ к приватным данным, чтение недоверенного внешнего текста или право отправлять данные наружу без проверки.',
          'Добавить вежливую просьбу в начало системной инструкции.',
        ],
        answer: 1,
        explain: 'Текстовые запреты не дают стопроцентной защиты от скрытых команд в письмах и файлах; надёжно работает только разрыв самой цепочки прав и контроля.',
      },
      {
        q: 'Чем косвенный Prompt Injection опаснее прямого?',
        options: [
          'Он прячется внутри обычных входящих данных (письма, резюме, документы), которые помощник читает по заданию сотрудника.',
          'Он работает только при отключённом интернете.',
          'Он влияет лишь на скорость ответа, но не на действия.',
        ],
        answer: 0,
        explain: 'Модель смешивает инструкции и внешние данные в одном потоке слов, поэтому необходимы минимум доступа, проверка входа и подтверждение человека перед действием.',
      },
    ],
    'p11-ai-workflows-and-org-adoption': [
      {
        q: 'Какое правило спасает команду от «ИИ-шума» при запуске фоновых агентов?',
        options: [
          'Обязательное требование доказательств: краткий вывод, прямые ссылки на источники и явный перечень спорных мест для решения человека.',
          'Автоматическая рассылка всех сырых черновиков в общий чат каждые 15 минут.',
          'Полный отказ от проверки цифр, если текст звучит гладко.',
        ],
        answer: 0,
        explain: 'Узким местом становится внимание людей. Ссылка на доказательства сокращает проверку с двадцати минут до двадцати секунд.',
      },
      {
        q: 'Как честно считать возврат инвестиций (ROI) от внедрения ИИ-помощников в отделе?',
        options: [
          'Умножить число сгенерированных страниц на ставку сотрудника.',
          'Учесть сэкономленное время за вычетом времени на проверку, стоимости запросов и доли переделок.',
          'Считать только самую низкую цену за тысячу токенов.',
        ],
        answer: 1,
        explain: 'Если черновики генерируются дёшево, но команда часами ловит ошибки и вычищает воду, реальный ROI становится отрицательным.',
      },
    ],
    '19-background-agents-and-software-factory': [
      {
        q: 'Почему для асинхронных фоновых агентов (Stripe Minions, Ramp Inspect, Spotify Honk) критично требование «prove your work»?',
        options: [
          'Без автоматической самопроверки (тесты, сборка, логи, скриншоты) очередь сырых PR перегружает ревью людей и сводит выигрыш от параллельности к нулю.',
          'Потому что облачные песочницы не умеют пушить ветки.',
          'Чтобы увеличить расход токенов на один PR.',
        ],
        answer: 0,
        explain: 'По закону Амдала узким местом команды становится человеческое ревью. Агент должен приносить уже проверенный и готовый к оценке артефакт.',
      },
      {
        q: 'Какой побочный эффект может вызвать наивный mid-session роутинг между разными моделями внутри LLM Gateway?',
        options: [
          'Полное отключение логирования.',
          'Потеря попаданий в KV/prefix cache при смене провайдера или модели посреди длинного диалога, что делает «дешёвую» модель дороже.',
          'Несовместимость с HTTP/2.',
        ],
        answer: 1,
        explain: 'Роутить запросы выгоднее на уровне задачи или сессии целиком, а не переключать модель на каждом отдельном ходе с длинным префиксом.',
      },
    ],
  };

  window.BOOK_INTERACTIVE = {
    TRACKS,
    SEARCH_SUGGESTIONS,
    LABS,
    SELF_CHECKS,
  };
})();
