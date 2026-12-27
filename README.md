# AI & Agent Engineering: Интерактивный учебник в 3 уровнях

**[Открыть интерактивный учебник онлайн](https://skullkon.github.io/ai-agent-engineering/)**

Сквозной учебник на русском языке по открытым материалам трёх курсов Стэнфорда (2026) без домашек и академической воды. Выберите подходящую глубину прямо в шапке сайта: **Новичкам | Практик | Senior**.

![AI & Agent Engineering Stack](assets/images/00-hero-stack.png)

## Три уровня глубины

| Уровень | Кому подойдёт | Объём | Открыть онлайн |
| --- | --- | --- | --- |
| **Новичкам** | Менеджеры, аналитики, редакторы, любознательные читатели | **9 глав (`b00`–`b08`)**, бытовые аналогии, 0 кода и формул, 9 иллюстраций, 16 вопросов самопроверки | [Открыть «Новичкам»](https://skullkon.github.io/ai-agent-engineering/#b00-start) |
| **Практик** | Продактам, фаундерам, системным аналитикам и руководителям, которым нужна глубина без кода | **12 глав (`p00`–`p11`)**, механизмы LLM, юнит-экономика, RAG, MCP, Context Engineering, Evals, безопасность и внедрение, 24 Mermaid-схемы, 22 вопроса самопроверки | [Открыть «Практик»](https://skullkon.github.io/ai-agent-engineering/#p00-roadmap) |
| **Senior** | Senior Backend разработчики и архитекторы AI-систем | **20 глав (`00`–`19`)**, полная инженерная версия по Stanford CS336, CS329Z и CS146S, 4 лаборатории, 38 вопросов самопроверки | [Открыть «Senior»](https://skullkon.github.io/ai-agent-engineering/#00-roadmap) |

## Что внутри

| Состав | Подробности |
| --- | --- |
| **41 глава в 3 уровнях** | 9 (`Новичкам`) + 12 (`Практик`) + 20 (`Senior`) — независимый прогресс чтения и поиск внутри каждого уровня |
| **4 интерактивные лаборатории** | Калькулятор KV-Cache & H100 (гл. 05), симулятор `p^k` и Observation Masking (гл. 07), Hybrid Search RRF (гл. 08), `pass@k` vs `pass^k` и бюджет CI (гл. 13) |
| **76 вопросов самопроверки** | Active Recall с разбором ответов: 16 (`b01`–`b08`) + 22 (`p01`–`p11`) + 38 (`01`–`19`) |
| **23 авторские схемы + Mermaid** | 9 схем Senior, 9 бытовых иллюстраций Новичкам, 5 архитектурных схем Практику + десятки Mermaid-диаграмм с зумом в лайтбоксе |
| **3-уровневый переключатель** | `Новичкам | Практик | Senior` всегда доступен прямо в шапке, в боковом меню и на мобильном экране без доп. параметров |
| **Удобная читалка** | Локальные кириллические шрифты (`Literata`, `IBM Plex Sans`, `IBM Plex Mono`), светлая и тёмная темы, маршруты чтения, режим фокуса (`F`), поиск (`/` или `Ctrl+K`), заметки с экспортом в `.md` |
| **Полный офлайн** | Все шрифты и библиотеки (`marked`, `mermaid`, `katex`, `highlight.js`) лежат локально в `site/vendor/` |

## Маршруты чтения

- **Быстрый трек за выходные (6 глав):** `00` → `05` → `07` → `09` → `10` → `17`
- **Инфраструктура и инференс (6 глав):** `01` → `02` → `03` → `04` → `05` → `06`
- **Продакшн-агенты и качество (9 глав):** `07` → `08` → `09` → `10` → `11` → `12` → `13` → `14` → `15`
- **AI-Native SDLC и Software Factory (4 главы):** `16` → `17` → `18` → `19`

---

## Оглавление

### Введение
- [Глава 00. Карта учебника и как его читать](chapters/00-roadmap.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#00-roadmap)

### Часть I. Как LLM работают на самом деле *(CS336 + CS329Z L2)*
- [Глава 01. Токенизация и физика контекста](chapters/01-tokenization-and-context.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#01-tokenization-and-context)
- [Глава 02. Архитектура современных трансформеров и MoE](chapters/02-transformer-architectures-moe.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#02-transformer-architectures-moe)
- [Глава 03. GPU-железо, Memory Wall и FlashAttention](chapters/03-gpu-hardware-and-flashattention.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#03-gpu-hardware-and-flashattention)
- [Глава 04. Претрейн, параллелизм, Scaling Laws и данные](chapters/04-pretraining-scaling-and-data.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#04-pretraining-scaling-and-data)
- [Глава 05. Инференс в продакшне: KV-cache, PagedAttention и Structured Outputs](chapters/05-inference-kv-cache-and-serving.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#05-inference-kv-cache-and-serving) *(лаборатория)*
- [Глава 06. Post-training, рассуждающие модели (RLVR/GRPO) и мультимодальность](chapters/06-post-training-and-reasoning-rl.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#06-post-training-and-reasoning-rl)

### Часть II. Инженерия AI-агентов *(CS329Z + CS146S)*
- [Глава 07. От промпта к Compound AI Systems и циклу агента](chapters/07-compound-ai-and-agent-loop.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#07-compound-ai-and-agent-loop) *(лаборатория)*
- [Глава 08. Продакшн RAG: от BM25 до Hybrid Fusion и Agentic RAG](chapters/08-production-rag.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#08-production-rag) *(лаборатория)*
- [Глава 09. Tool Use, Function Calling и архитектура MCP](chapters/09-tool-use-and-mcp.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#09-tool-use-and-mcp)
- [Глава 10. Context Engineering и паттерны агентного цикла](chapters/10-context-engineering-and-patterns.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#10-context-engineering-and-patterns)
- [Глава 11. Архитектура памяти агентов](chapters/11-agent-memory-architectures.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#11-agent-memory-architectures)
- [Глава 12. Мультиагентные системы, фреймворки и оркестрация](chapters/12-multi-agent-and-orchestration.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#12-multi-agent-and-orchestration)

### Часть III. Качество, оптимизация и безопасность *(CS329Z + CS336 Eval + CS146S Security)*
- [Глава 13. Evals и бенчмарки: тестирование недетерминированных систем](chapters/13-evals-and-benchmarks.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#13-evals-and-benchmarks) *(лаборатория)*
- [Глава 14. Data Flywheels и оптимизация агентов](chapters/14-data-flywheels-and-optimization.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#14-data-flywheels-and-optimization)
- [Глава 15. Безопасность агентов, приватность и Guardrails](chapters/15-agent-security-and-guardrails.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#15-agent-security-and-guardrails)

### Часть IV. AI-Native разработка ПО и Software Factory *(CS146S + CS329Z)*
- [Глава 16. Устройство SOTA Coding Agents изнутри](chapters/16-coding-agents-under-the-hood.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#16-coding-agents-under-the-hood)
- [Глава 17. Spec-Driven Development, Skills, Hooks и кастомизация агентов](chapters/17-specs-skills-and-customization.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#17-specs-skills-and-customization)
- [Глава 18. Agent-Ready кодовые базы и Agentic Code Review](chapters/18-agent-ready-repos-and-code-review.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#18-agent-ready-repos-and-code-review)
- [Глава 19. Фоновые агенты, Software Factory и AI-Native команда](chapters/19-background-agents-and-software-factory.md) · [веб](https://skullkon.github.io/ai-agent-engineering/#19-background-agents-and-software-factory)

---

## Локальное чтение и пересборка

Откройте `index.html` напрямую в браузере (работает по `file:///` без сервера). После правки любых `.md`-файлов в `chapters/` пересоберите индекс данных:

```powershell
powershell -ExecutionPolicy Bypass -File d:\Learn\build-html.ps1
```

Дизайн-токены и решения читалки описаны в [`DESIGN.md`](DESIGN.md), редакционный стандарт ясности и анти-штампов — в [`EDITORIAL_PLAYBOOK.md`](EDITORIAL_PLAYBOOK.md).

## Источники

- [Stanford CS336: Language Modeling from Scratch (Spring 2026)](https://cs336.stanford.edu/) и [github.com/stanford-cs336](https://github.com/stanford-cs336)
- [Stanford CS329Z: Engineering AI Agents (Fall 2026)](https://cs329z.stanford.edu/) и [github.com/cs329z](https://github.com/cs329z)
- [Stanford CS146S: The Modern Software Developer](https://themodernsoftware.dev/) и [архив заданий Fall 2025](https://github.com/mihail911/modern-software-dev-assignments)
