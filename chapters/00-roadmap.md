# Глава 00. Карта учебника и как его читать

*Единая навигация по сквозному курсу AI & Agent Engineering для Senior Backend-разработчика: от физики GPU-памяти и KV-cache до RAG, MCP, evals, безопасности и флотов фоновых агентов.*

**Источники:** [Stanford CS336 (Spring 2026)](https://cs336.stanford.edu/), [Stanford CS329Z (Fall 2026)](https://cs329z.stanford.edu/), [Stanford CS146S (Fall 2026 open + Fall 2025 archive)](https://themodernsoftware.dev/).

---

## Для кого эта книга и зачем она нужна

Этот учебник написан **не для студентов и не для ML-исследователей**, а для опытного бэкенд-инженера, который привык мыслить категориями кэшей, планировщиков запросов в БД, распределённых транзакций, I/O-bottlenecks, очередей, SLO и CI/CD.

Главная проблема разрозненных гайдов по AI в том, что они либо тонут в академическом матане обратного распространения ошибки, либо сводятся к поверхностным «10 промптам для Cursor». Здесь оба мира сведены в один стек:

- **Ментальные модели вместо зазубривания фреймворков.** API LangGraph, OpenAI, Anthropic и vLLM меняются каждые полгода; физика *memory wall*, префиксного *KV-cache*, гибридного *RAG*, контекстной инженерии и *eval-driven development* остаётся прежней.
- **Никаких домашек и академической воды.** Вместо упражнений на сдачу — разборы реальных продакшн-архитектур, аннотированный код, бэк-оф-зе-энвелоп расчёты задержек/денег и таблицы режимов отказа (*failure modes*).
- **Честные аналогии с бэкендом.** *Attention* сравнивается с мягким index scan, *PagedAttention* — с виртуальной памятью ОС, *agent harness* — с event loop и worker-пулом, а *MCP Gateway* — с API gateway и Zero Trust RBAC.

![AI & Agent Engineering Stack](../assets/images/00-hero-stack.png)
*Четырёхслойный стек учебника: от железа, токенизации и инференса через агентный цикл, память и RAG — к evals, безопасности и AI-Native Software Factory.*

### Как все 4 слоя соединяются в одном продакшн-запросе

```mermaid
flowchart TD
    L4["Слой 4 (Гл. 16-19): Software Factory, Coding Agents, MCP Portal, AI-SRE"]
    L3["Слой 3 (Гл. 13-15): Evals, Tracing, Data Flywheels, Security & Guardrails"]
    L2["Слой 2 (Гл. 07-12): Agent Loop, RAG, MCP Tools, Context & Memory"]
    L1["Слой 1 (Гл. 01-06): Tokens, Transformer/MoE, GPU HBM, KV-cache, RLVR"]
    L4 -->|"Очереди, бюджеты, песочницы"| L3
    L3 -->|"Проверки, политики, телеметрия"| L2
    L2 -->|"Промпты, схемы, кэш префикса"| L1
```

---

## Как три курса Стэнфорда слились в 4 единых слоя

Вместо трёх изолированных конспектов материалы сведены по **архитектурным слоям** от «железа» к команде и продакшн-эксплуатации:

| Часть учебника | Главы | Основные первоисточники | Глубина и фокус для бэкенда |
| :--- | :---: | :--- | :--- |
| **Часть I. Как LLM работают на самом деле** | 01–06 | **CS336 Spring 2026** + CS329Z L2 | **Глубина A:** без тяжёлого матана претрейна. Фокус на токенизации, MoE, *GPU memory wall*, FlashAttention, *KV-cache*, PagedAttention, structured outputs и интуиции RLVR/GRPO |
| **Часть II. Инженерия AI-агентов** | 07–12 | **CS329Z Fall 2026** + CS146S | Compound AI Systems, *agent loop*, продакшн RAG (BM25 + Dense + RRF + Agentic RAG), Tool Use и MCP, *context engineering*, память и мультиагентные паттерны |
| **Часть III. Качество, оптимизация и безопасность** | 13–15 | **CS329Z** + CS336 Eval + CS146S Security | Evals для недетерминированных систем, трассировка, *data flywheels*, оптимизация цены/задержки, *prompt injection*, sandboxing и guardrails |
| **Часть IV. AI-Native разработка ПО и Software Factory** | 16–19 | **CS146S Fall 2026 (open) + Fall 2025** + CS329Z L19 | Устройство SOTA coding-агентов, spec-driven development, *skills/hooks*, agent-ready репозитории, фоновые флоты агентов, AI-SRE, проактивные агенты и экономика шлюзов |

> [!NOTE]
> **О политике открытых источников (прозрачность без домыслов).**
> Учебник построен **строго по открытым материалам**: опубликованным PDF-слайдам, `.py`/`.ipynb`/`.md`-файлам курсов, архиву Fall 2025 CS146S и открытым инженерным блогам (Spotify, Stripe, Ramp, LangChain, Warp, Cloudflare, Uber). Закрытые Google Slides CS146S Fall 2026 и видео с антибот-ограничениями YouTube **не обходились**.

| Источник / статус | Как учтён в учебнике |
| :--- | :--- |
| **CS336 Spring 2026** (публичные `.py`/`.pdf`) | Основа Части I (Главы 01–06) и eval-контекста Главы 13 на глубине A |
| **CS329Z Fall 2026** (публичные `.pdf`/`.py`/`.ipynb`) | Основа Частей II–III и раздела проактивных агентов в Главе 19 |
| **CS146S Fall 2025** (открытые конспекты и архив заданий) | Основа coding-агентов, security и AI DevOps (Главы 15–19) |
| **CS146S Fall 2026** (открытые статьи / блоги индустрии) | Проверенные кейсы Spotify, Stripe, Ramp, Open SWE, Warp, Cloudflare, Uber |
| **4 гостевые лекции без публичных слайдов** | Не реконструировались «по памяти»: кратко упомянуты лишь открытые факты (в т.ч. **Dan Fu** из Hazy Research — FlashAttention/ядра и **Daniel Selsam** — reasoning в CS336; fireside chat **Andrew Ng** в CS329Z — в Главе 19) |
| **Закрытые Google Slides и защищённые YouTube-видео** | **Исключены намеренно**, без попыток обхода ограничений |

---

## Бэкенд-словарь: как переводить AI-термины на знакомый язык

Эта таблица работает как быстрый индекс ментальных моделей на протяжении всей книги:

| Концепт из мира LLM / агентов | Ближайший аналог в Backend / Distributed Systems | Где разбирается подробно |
| :--- | :--- | :--- |
| **Tokenization & Context Window** | Wire encoding + фиксированный буфер RAM на запрос | [Глава 01](01-tokenization-and-context.md) |
| **GPU Memory Wall / Roofline** | I/O-bound vs CPU-bound запрос; пропускная способность памяти | [Глава 03](03-gpu-hardware-and-flashattention.md) |
| **KV-cache & PagedAttention** | Prepared statement / page cache + виртуальная память ОС | [Глава 05](05-inference-kv-cache-and-serving.md) |
| **Structured Outputs (FSM)** | Строгая Protobuf/JSON-схема, гарантированная при сериализации | [Глава 05](05-inference-kv-cache-and-serving.md) |
| **Agent Loop & Harness** | Event loop + ограниченный retry-контроллер + worker pool | [Глава 07](07-compound-ai-and-agent-loop.md) |
| **Hybrid RAG (BM25 + Dense + RRF)** | Полнотекстовый индекс + векторный индекс + rank fusion | [Глава 08](08-production-rag.md) |
| **MCP / Tool Calling** | RPC-контракты, API Gateway и сервис-дискавери | [Глава 09](09-tool-use-and-mcp.md) |
| **Context Engineering & Compaction** | Управление working set, eviction-политика, payload projection | [Глава 10](10-context-engineering-and-patterns.md) |
| **Agent Memory (episodic/semantic)** | L1/L2-кэш, журнал событий (event log) и материализованные представления | [Глава 11](11-agent-memory-architectures.md) |
| **Multi-Agent Orchestration** | Saga / DAG / Temporal workflow и координация микросервисов | [Глава 12](12-multi-agent-and-orchestration.md) |
| **Evals & Golden Sets** | Интеграционные тесты, smoke-тесты и canary-метрики в CI/CD | [Глава 13](13-evals-and-benchmarks.md) |
| **Prompt Injection & Sandboxing** | SQL/command injection + контейнеризация, seccomp и least privilege | [Глава 15](15-agent-security-and-guardrails.md) |
| **Enterprise MCP Portal & LLM Gateway** | Zero Trust ingress, rate limiting, RBAC, FinOps-атрибуция | [Глава 19](19-background-agents-and-software-factory.md) |

---

## Четыре маршрута чтения

Вам не обязательно читать 19 глав линейно. Выберите трек под текущую рабочую задачу:

```mermaid
flowchart LR
    S["Старт (Глава 00)"] --> R1["Быстрый трек за выходные: 05 → 07 → 09 → 10 → 17"]
    S --> R2["LLM-инфраструктура: 01 → 02 → 03 → 04 → 05 → 06"]
    S --> R3["Продакшн-агенты и качество: 07 → 08 → 09 → 10 → 11 → 12 → 13 → 14 → 15"]
    S --> R4["Полный сквозной стек: 01 → 19"]
```

| Маршрут | Последовательность глав | Для кого и какой результат даст |
| :--- | :--- | :--- |
| **1. Быстрый трек за выходные** | `05 → 07 → 09 → 10 → 17` | Практикующему бэкенд-инженеру, который хочет за два вечера понять физику инференса, архитектуру агентного цикла, MCP, работу с контекстом и эффективную настройку coding-агентов (*specs, skills, hooks*) |
| **2. Глубокий трек LLM-инфраструктуры** | `01 → 02 → 03 → 04 → 05 → 06` | Тем, кто разворачивает self-hosted модели, профилирует TTFT/TPOT, настраивает vLLM/SGLang, планирует GPU-кластеры или разбирается, как работают рассуждающие модели (RLVR/GRPO) |
| **3. Продакшн-агенты и качество** | `07 → 08 → 09 → 10 → 11 → 12 → 13 → 14 → 15` | Инженерам и техлидам, строящим клиентские AI-сервисы: надёжный RAG, MCP-интеграции, долгосрочная память, оркестрация, регрессионные evals, удешевление и защита от *prompt injection* |
| **4. Полный сквозной стек (Software Factory)** | `01 → 02 → … → 19` | Архитекторам, Staff/Principal-инженерам и EM, выстраивающим AI-native платформу, фоновые флоты агентов, AI-SRE, корпоративные MCP/LLM-шлюзы и экономику токенов |

> [!TIP]
> **Если вы сомневаетесь, с чего начать:** откройте [Главу 05](05-inference-kv-cache-and-serving.md) (чтобы сразу почувствовать цену токена и физику latency) и [Главу 10](10-context-engineering-and-patterns.md) (чтобы увидеть главный рычаг качества любого агента). После них остальные главы ложатся на прочный фундамент.

---

## Полное оглавление и карта глав

### Часть I. Как LLM работают на самом деле *(CS336 + CS329Z L2)*
- [Глава 01. Токенизация и физика контекста](01-tokenization-and-context.md) — BPE, стоимость токенов, почему длинные JSON и редкие языки раздувают счёт и портят reasoning.
- [Глава 02. Архитектура современных трансформеров и MoE](02-transformer-architectures-moe.md) — RMSNorm, SwiGLU, RoPE, GQA/MLA и разреженные Mixture-of-Experts с позиции пропускной способности и памяти.
- [Глава 03. GPU-железо, Memory Wall и FlashAttention](03-gpu-hardware-and-flashattention.md) — HBM vs SRAM, arithmetic intensity, Roofline-модель и почему IO-aware ядра кратно ускоряют attention.
- [Глава 04. Претрейн, параллелизм, Scaling Laws и данные](04-pretraining-scaling-and-data.md) — Chinchilla, data/tensor/pipeline parallelism, ZeRO/FSDP и почему качество данных бьёт размер модели.
- [Глава 05. Инференс в продакшне: KV-cache, PagedAttention и Structured Outputs](05-inference-kv-cache-and-serving.md) — *prefill* vs *decode*, расчёт памяти KV-cache, continuous batching, prefix caching и FSM-ограничение JSON-схем.
- [Глава 06. Post-training, рассуждающие модели (RLVR/GRPO) и мультимодальность](06-post-training-and-reasoning-rl.md) — SFT, DPO, проверяемые награды (RLVR), GRPO, test-time compute и базовые принципы VLM.

### Часть II. Инженерия AI-агентов *(CS329Z + CS146S)*
- [Глава 07. От промпта к Compound AI Systems и циклу агента](07-compound-ai-and-agent-loop.md) — анатомия *agent harness*, ReAct-цикл, детерминированные и агентские контуры, обработка ошибок.
- [Глава 08. Продакшн RAG: от BM25 до Hybrid Fusion и Agentic RAG](08-production-rag.md) — чанкинг, эмбеддинги, BM25 + Dense, Reciprocal Rank Fusion, reranking и многошаговый Agentic RAG.
- [Глава 09. Tool Use, Function Calling и архитектура MCP](09-tool-use-and-mcp.md) — проектирование контрактов инструментов, Model Context Protocol, транспорты, авторизация и борьба с *context bloat*.
- [Глава 10. Context Engineering и паттерны агентного цикла](10-context-engineering-and-patterns.md) — *context rot*, компактификация, прогрессивное раскрытие, субагентная изоляция и выбор между workflow и агентом.
- [Глава 11. Архитектура памяти агентов](11-agent-memory-architectures.md) — рабочая, эпизодическая, семантическая и процедурная память, графы знаний, TTL и борьба со stale-фактами.
- [Глава 12. Мультиагентные системы, фреймворки и оркестрация](12-multi-agent-and-orchestration.md) — supervisor/router/handoff/swarm, распределённое состояние, чекпоинты, идемпотентность и цена координации.

### Часть III. Качество, оптимизация и безопасность *(CS329Z + CS336 Eval + CS146S Security)*
- [Глава 13. Evals и бенчмарки: тестирование недетерминированных систем](13-evals-and-benchmarks.md) — golden sets, error analysis, LLM-as-a-Judge, детерминированные оракулы и регрессионные гейты в CI.
- [Глава 14. Data Flywheels и оптимизация агентов](14-data-flywheels-and-optimization.md) — логи продакшн-траекторий, дистилляция, prompt/tool-оптимизация, кэширование и снижение стоимости на задачу.
- [Глава 15. Безопасность агентов, приватность и Guardrails](15-agent-security-and-guardrails.md) — прямые и косвенные *prompt injections*, *lethal trifecta*, песочницы, least privilege и политика безопасности.

### Часть IV. AI-Native разработка ПО и Software Factory *(CS146S + CS329Z)*
- [Глава 16. Устройство SOTA Coding Agents изнутри](16-coding-agents-under-the-hood.md) — как устроены CLI- и IDE-агенты: инструменты поиска/редактирования, диффы, контекстный бюджет и работа с worktrees.
- [Глава 17. Spec-Driven Development, Skills, Hooks и кастомизация агентов](17-specs-skills-and-customization.md) — `CLAUDE.md`/`AGENTS.md`, переиспользуемые *skills*, детерминированные *hooks*, slash-команды и воспроизводимые рабочие процессы.
- [Глава 18. Agent-Ready кодовые базы и Agentic Code Review](18-agent-ready-repos-and-code-review.md) — почему строгие типы, быстрые тесты и модульность кратно усиливают агентов; автоматизированное ревью и ловля регрессий.
- [Глава 19. Фоновые агенты, Software Factory и AI-Native команда](19-background-agents-and-software-factory.md) — кейсы Spotify, Stripe, Ramp, Open SWE и Warp; AI-SRE; проактивные агенты (GUM/NAP/Coco); Enterprise MCP Portals, LLM Gateways и экономика Uber.

---

## Предпосылки и карта зависимостей

Если вы уверенно пишете продакшн-бэкенд на Python, Go, Rust, Java или TypeScript и знаете основы HTTP, SQL, Docker и CI/CD — этого достаточно. Никакой предварительной подготовки по PyTorch или линейной алгебре сверх интуиции матричного умножения не требуется.

| Если вы хотите прочитать… | Желательные предпосылки | Что можно смело пропустить на первом проходе |
| :--- | :--- | :--- |
| [Главы 05–06](05-inference-kv-cache-and-serving.md) (инференс и RLVR) | Базовое понимание [Главы 01](01-tokenization-and-context.md) (токены) и [Главы 03](03-gpu-hardware-and-flashattention.md) (HBM vs SRAM) | Детали претрейн-параллелизма из [Главы 04](04-pretraining-scaling-and-data.md) |
| [Главы 08–12](08-production-rag.md) (RAG, MCP, память, мультиагенты) | [Глава 07](07-compound-ai-and-agent-loop.md) (цикл агента) | Всю Часть I (достаточно интуиции о стоимости и окне контекста) |
| [Главы 13–15](13-evals-and-benchmarks.md) (evals, оптимизация, безопасность) | Базовый опыт сборки хотя бы одного RAG/tool-агента (07–10) | Детали реализации ядра трансформера (02–04) |
| [Главы 16–19](16-coding-agents-under-the-hood.md) (coding-агенты и Software Factory) | [Глава 09](09-tool-use-and-mcp.md) (MCP), [Глава 10](10-context-engineering-and-patterns.md) (контекст), [Глава 15](15-agent-security-and-guardrails.md) (угрозы) | Подробности обучения моделей (04, 06) |

---

## Как удобно читать и работать с книгой

1. **Офлайн-читалка в браузере:** откройте [`../index.html`](../index.html) двойным кликом — работает по `file:///` без локального сервера. Поддерживаются тёмная/светлая темы, поиск, оглавление справа, подсветка кода, формулы **KaTeX** и диаграммы **Mermaid**.
2. **Markdown напрямую:** все главы лежат в `d:\Learn\chapters\` и отлично рендерятся в **Obsidian**, **VS Code** или **GitHub**.
3. **Пересборка индекса после правок:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File d:\Learn\build-html.ps1
   ```
4. **Структура каждой главы:** мотивация через бэкенд-аналогии → разбор механики с числами и Mermaid-схемой → аннотированный код/конфиг → таблица компромиссов и failure modes → шпаргалка (*Cheat Sheet*) → проверенные ссылки на первоисточники.
5. **Соглашение о терминах:** поясняющий текст написан на живом русском инженерном языке, а устоявшиеся англоязычные термины (`KV-cache`, `prefill/decode`, `harness`, `MCP`, `evals`, `prompt injection`, `context rot`, `worktree`, `RAG`, `reranking`, `RLVR`, `GRPO`) сознательно сохранены без искусственной русификации.

> [!IMPORTANT]
> **Практический ритм чтения:** читайте главы не пассивно, а с одной конкретной задачей из вашего репозитория или продакшна. Например, после Главы 05 прикиньте объём KV-cache под ваш реальный p95 контекста; после Главы 15 проверьте ваши агенты на *lethal trifecta*; после Главы 19 — спроектируйте лимит бюджета и политику `WriteGuard` для вашего MCP-шлюза.

---

## Чеклист первых 30 дней для Senior Backend-инженера

Чтобы книга сразу окупилась в работе, можно привязать чтение к трём конкретным инженерным артефактам:

1. **Неделя 1 — Контроль задержки и стоимости (Главы 01, 05, 10):** замерьте долю префиксного кэша (*prefix/prompt cache hit rate*) в одном реальном AI-пайплайне, найдите самый крупный источник *context bloat* (раздутые JSON-схемы, дампы логов, лишние MCP-инструменты) и введите бюджет контекста с компактификацией.
2. **Неделя 2 — Тестируемость и безопасность (Главы 07, 09, 13, 15):** соберите минимальный golden set из 20–50 реальных кейсов (включая негативные и граничные), добавьте детерминированные проверки в CI и убедитесь, что агентные инструменты работают по принципу *least privilege* с изоляцией недоверенных данных.
3. **Неделя 3–4 — AI-Native репозиторий и фоновая автоматизация (Главы 16–19):** задокументируйте архитектурные границы и команды верификации в `AGENTS.md`/`CLAUDE.md`, ускорьте локальные тесты и линтеры, затем вынесите одну узкую рутинную задачу (например, обновление зависимостей или триаж упавшего CI) в изолированную фоновую песочницу с обязательным `ProofBundle` в PR.

---

## Первоисточники

- [Stanford CS336: Language Modeling from Scratch (Spring 2026)](https://cs336.stanford.edu/) и код на [github.com/stanford-cs336](https://github.com/stanford-cs336)
- [Stanford CS329Z: Engineering AI Agents (Fall 2026)](https://cs329z.stanford.edu/) и материалы на [github.com/cs329z](https://github.com/cs329z)
- [Stanford CS146S: The Modern Software Developer](https://themodernsoftware.dev/) и [архив заданий Fall 2025](https://github.com/mihail911/modern-software-dev-assignments)
