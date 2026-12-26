# Глава 19. Фоновые агенты, Software Factory и AI-Native команда

*Как перейти от интерактивного «копилота» в IDE к асинхронным флотам автономных агентов, замкнутым контурам самопроверки, AI-SRE, проактивным системам и устойчивой экономике корпоративных LLM/MCP-шлюзов.*

**Источники:** CS329Z Fall 2026 (L19 *Proactive Agents*, Fireside Chat с Andrew Ng); CS146S Fall 2025 (W9a *AI DevOps*); открытые инженерные публикации CS146S Fall 2026 (Spotify Engineering, Stripe Dev Blog, Ramp Builders, LangChain Open SWE, Warp Oz/Factories, Cloudflare Blog, Uber Engineering).

---

## Зачем это бэкенд-инженеру

В первых поколениях AI-инструментов разработчик оставался **синхронным event loop'ом**: вы открывали чат в IDE, ждали генерацию, вручную запускали тесты, копировали трейс ошибки обратно в промпт и проверяли рендер. Пропускная способность такой схемы упирается в $O(1)$ внимания одного человека — вы не можете одновременно «нянчить» десять сессий, если каждой нужно каждые 30 секунд нажимать *Approve* или подсовывать вывод `pytest`.

С бэкенд-точки зрения это ровно та же эволюция, через которую проходили веб-сервисы двадцать лет назад: от синхронной обработки тяжёлых задач внутри HTTP-запроса — к **асинхронным очередям сообщений, пулам эфемерных воркеров, идемпотентным пайплайнам и наблюдаемым control planes**. Фоновый (background) coding-агент — это по сути распределённый воркер (аналог Celery/Sidekiq/Temporal-задачи), который:
1. Поднимается по событию (webhook из Slack, Linear, GitHub, CI или Datadog).
2. Получает изолированную эфемерную песочницу (контейнер, microVM или EC2 devbox).
3. Самостоятельно замыкает цикл обратной связи («докажи, что код работает» — тесты, линтеры, скриншоты, телеметрия).
4. Выдаёт на выход проверяемый артефакт (review-ready Pull Request, RCA-отчёт или diff в очереди).

На уровне организации здесь всплывают знакомые SRE- и platform-проблемы: **закон Амдала** (узкое место смещается с написания кода на code review), **взрывной рост OpEx** (Uber сжёг годовой AI-бюджет за 4 месяца), **blast radius** и Zero Trust авторизация инструментов через корпоративные **MCP Portals**.

---

## 1. От интерактивного ассистента к флоту фоновых агентов

### Анатомия асинхронного агента

Ключевой сдвиг, отличающий фонового агента от IDE-плагина, — **замкнутый контур верификации (closed-loop execution)**. Когда агент работает без человека в цикле, он обязан сам выполнять роль рантайма: компилировать, гонять тесты, читать ошибки линтера, проверять типы и прикладывать доказательства корректности к PR.

```mermaid
flowchart LR
    T["Триггер (Slack / Linear / GitHub / CI / Datadog)"] --> Q["Оркестратор и очередь задач"]
    Q --> S["Эфемерная песочница (EC2 / Modal VM / E2B / K8s)"]
    S --> H["Гидратация контекста (AGENTS.md, Docs, MCP)"]
    H --> L["Гибридный цикл: детерминированные шаги + LLM"]
    L --> V{"Самопроверка: тесты, типы, линтер, UI?"}
    V -- "Ошибка (попытки < N)" --> L
    V -- "Пройдено" --> PR["Review-ready PR + артефакты (логи, скриншоты, трейс)"]
    PR --> HR["Человек: Review, Taste & Merge"]
```

Каждый элемент этого конвейера решает конкретный инженерный класс проблем:

| Компонент | Бэкенд-аналог | Зачем критичен для агентов |
| :--- | :--- | :--- |
| **Triggers** | Webhook / Event Bus (Kafka, SQS) | Снимают необходимость ручного копирования контекста из тикета или алерта |
| **Ephemeral Sandboxes** | Stateless Worker Pods / Firecracker | Изолируют shell-доступ, ограничивают network egress и blast radius |
| **Pre-warmed Images** | Connection Pool / Warm Lambda | Срезают холодный старт установки зависимостей с минут до секунд |
| **Hybrid Blueprints** | DAG / State Machine (Temporal) | Не тратят токены там, где хватает детерминированного скрипта (форматтер, тесты, git push) |
| **Proof Artifacts** | Distributed Traces & Integration Tests | Снижают когнитивную нагрузку на ревьюера: PR приходит с доказательством, а не «поверь мне» |

### Бэк-оф-зе-энвелоп экономика флота и узкое место ревью

Допустим, команда из 50 инженеров начинает запускать параллельный флот фоновых агентов. Пусть время генерации PR падает с $T_{\text{code}} = 120$ мин до практически нулевого активного времени инженера (агент работает в фоне 10 мин), но среднее время качественного человеческого ревью и архитектурной валидации остаётся $T_{\text{review}} = 15$ мин.

Если один инженер раньше выдавал $3$ PR/день (при доле чистого кодинга в $6$ ч), то теперь он легко ставит в очередь $15$ агентских PR/день. Без автоматической предверификации и жёсткого отсева на уровне CI:

$$\text{Load}_{\text{review}} = 15 \times 15\text{ мин} = 3{,}75\text{ ч/день на инженера}$$

При этом если доля «мусорных» или недочиненных PR составляет $p_{\text{fail}} = 0{,}3$, команда сжигает больше часа в день на ревью кода, который никогда не попадёт в `main`. По сути срабатывает **закон Амдала**: ускорение фазы кодирования до бесконечности упирается в непараллелизуемую фазу ревью, отладки и проверки инвариантов.

> [!IMPORTANT]
> Главная метрика Software Factory — не количество сгенерированных PR и не расход токенов, а **time-to-merged-correct-PR** с учётом стоимости ревью и доли откатов (revert rate). Без замкнутой самопроверки фоновые агенты превращаются в DDoS-атаку на внимание Senior-инженеров.

---

## 2. Реальные кейсы индустрии: Spotify, Stripe, Ramp, Open SWE и Warp

Индустриальные кейсы 2025–2026 годов сходятся в одном неинтуитивном выводе: **побеждает не «самая умная модель», а зрелая внутренняя платформа разработки (DX)** — быстрые песочницы, строгие типы, предсказуемый CI и стандартизированная топология сервисов.

| Компания / Система | Песочница и рантайм | Оркестрация и цикл | Триггеры и верификация | Подтверждённый масштаб / урок |
| :--- | :--- | :--- | :--- | :--- |
| **Spotify — Honk** | Изолированные K8s-контейнеры поверх **Fleet Management** (*Fleetshift*) | Замена AST/regex-скриптов миграций на агентский цикл (Claude Code / Claude Agent SDK) | Задачи на миграции across-fleet; локальная сборка, тесты, ретраи, строгие feedback loops | **1 500+ PR** (Part 1), масштабирование на миграции датасетов (Part 4). Платформа (**Backstage**) важнее промпта |
| **Stripe — Minions** | Предпрогретые **AWS EC2 devboxes** (старт за секунды), строгий network egress | Форк **Goose** (Block) + **Blueprints** (гибрид детерминированного кода и LLM-узлов) | Slack-треды / эмодзи; центральный MCP-сервер, Sorbet-типы, линтеры, полный CI | **1 300+ смерженных PR/неделю** с 0% ручного кода (100% ревью людьми). Успех на проприетарном Ruby/Sorbet стеке |
| **Ramp — Inspect** | Песочницы **Modal VM** — точное зеркало локального стека (Postgres, Redis, Vite, Temporal) | Собственный мультиплеер-агент с доступом к корп. инструментам | Slack, GitHub, Linear, Chrome-расширение; Buildkite, Sentry, Datadog, LaunchDarkly + **скриншоты и live preview** для UI | **30–40%+** всех смерженных PR в репозиториях. Закрывает *open-loop problem*, доказывая работу сам |
| **LangChain — Open SWE** | Облачные песочницы **E2B** или **Daytona** (шаблоны с зависимостями) | Open-source граф (**LangGraph** + Deep Agents): *Manager/Planner → Programmer → Reviewer* | GitHub Issues, Slack, Linear; curated toolsets, `AGENTS.md`, *double texting* (вмешательство на лету) | Эталонная открытая архитектура (`langchain-ai/open-swe`) для самостоятельной сборки аналога Minions/Inspect |
| **Warp — Oz / Factories** | Облачные Docker/VM или **self-hosted воркеры** (Docker/K8s) в приватной сети | BYO-harness: оркестрирует Claude Code, OpenAI Codex или нативный агент Warp | Slack, Linear, GitHub/GitLab/Bitbucket, cron, webhooks; артефакты сборки и транскрипты | Инфраструктурный слой *Software Factory* без lock-in на одного поставщика модели или харнесса |

### Четыре практических паттерна из этих кейсов

1. **Эволюция от скриптов к семантике (Spotify).** Spotify не выбрасывал *Fleet Management*: инфраструктура таргетинга репозиториев, создания PR и гейтов ревью осталась прежней. LLM-агент просто заменил хрупкий AST/regex-скрипт там, где требовалось семантическое понимание (например, миграции Java `AutoValue` → `Record` или сложные обновления downstream-потребителей датасетов).
2. **Детерминированные рельсы вокруг недетерминизма (Stripe Blueprints).** Заставлять LLM каждый раз «решать», стоит ли запустить линтер или `git push`, — расточительно и ненадёжно. В *Blueprints* граф исполнения задаётся кодом: критические проверки и мутации вынесены в обычные детерминированные функции, а агент вызывается строго в узлах, требующих рассуждений и правки кода.
3. **«Дай агенту инструменты доказать работу» (Ramp).** Если агент не видит Postgres, Redis, feature flags (LaunchDarkly) или браузерный рендер, человек вынужден работать для него рантаймом. Включая телеметрию (Sentry/Datadog) и скриншоты в цикл агента, Ramp переносит бремя проверки с ревьюера на саму систему.
4. **Mid-task steering без потери контекста (Open SWE / Inspect).** В продакшне задачи редко идеально специфицированы с первой попытки. Возможность «дописать» уточнение в работающую фоновую сессию (*double texting* в Open SWE или совместная веб-сессия в Ramp Inspect) спасает от перезапуска всего пайплайна с нуля.

![AI-Native Software Factory](../assets/images/08-software-factory.png)
*Концептуальная схема AI-Native Software Factory: от событийных триггеров через пул изолированных песочниц и контур самопроверки к review-ready PR, AI-SRE и корпоративным шлюзам.*

---

## 3. Software Factory и Post-Deployment SRE-агенты

Согласно материалам CS146S (Fall 2025, гостевая лекция **Resolve AI**), **написание кода занимает лишь ~30% инженерного времени**. Более сложные **70%** — это эксплуатация кода в продакшне, где сталкиваются распределённые зависимости, разрозненные инструменты и неактуальные ранбуки. По оценкам, приведённым в лекции, простои и деградации сервисов обходятся компаниям из списка Global 2000 примерно в **\$400 млрд в год**.

### Четыре золотых сигнала и триаж в 3:12 ночи

В лекции разбирается классический сценарий: в 3:12 утра приходит алерт PagerDuty — всплеск ошибок HTTP 500 на запросах к БД. Обычный плейбук SRE отлично формализуется в граф рассуждений AI-SRE агента (такие системы уже строят **Resolve AI**, **Datadog Bits AI Agent**, **Splunk Observability Assistant**):

1. **Acknowledge & Assess** — подтвердить критичность по дашбордам app + DB, оценить масштаб (частичный сбой или полный даунтайм).
2. **Check the Four Golden Signals (начиная с БД):**
   - **Latency** — считать *отдельно* для успешных и упавших запросов (быстрые 500-ки искажают среднее, а *медленные ошибки* — самый опасный сигнал).
   - **Traffic** — спрос (RPS, транзакции в БД, сессии).
   - **Errors** — явные (HTTP 500), неявные (неверный payload при `200 OK`) и policy-based (нарушение SLO).
   - **Saturation** — перегрузка пулов коннектов, CPU, IOPS, блокировок (locks), памяти и лага репликации (система деградирует *до* достижения 100%).
3. **What Changed?** — корреляция с последним деплоем, миграцией БД, сменой feature flag или событием autoscaling.
4. **Localize Blast Radius** — все запросы или конкретные? Read vs write? Primary vs replicas? Один шард или кластер? Сторона приложения (пулы/таймауты) или БД (блокировки/нагрузка)?
5. **Fast Mitigations** — откат релиза/флага, выключение тяжёлых фоновых джоб, throttling, перенаправление чтений на реплики (или на primary при лаге репликации), рестарт подов приложения или реплик (но **не primary** без эскалации!).
6. **Stabilize & Monitor** — убедиться в отсутствии retry storms и каскадных сбоев.
7. **Communicate & Close Out** — апдейты каждые 10–15 минут, затем таймлайн, root cause и follow-up задачи.

Главные метрики AI-SRE: **MTTR** (Mean Time to Repair), число вовлечённых инженеров и влияние на клиентский SLA. Ключевое требование — **динамический граф знаний** (knowledge graph топологии сервисов), опора на реальные трейсы/спаны (**evidence-based RCA**) и полная **объяснимость и аудируемость** гипотез.

### Границы автономии и ограничения AI-SRE

Большинство современных решений сознательно начинают с **RCA и рекомендаций**, а не с автономного редактирования продакшн-кода или базы:

| Действие в продакшне | Безопасный уровень автономии | Почему / какой guardrail нужен |
| :--- | :--- | :--- |
| Сбор логов, метрик, трейсов, поиск корреляции с деплоями | **Полностью автономно** (Read-only) | Низкий риск; ускоряет первые 15 минут инцидента |
| Открытие черновика RCA-отчёта и PR с фиксом запроса/индекса | **Автономно → Human Review** | Проходит стандартный CI, тесты и ревью команды |
| Откат feature flag или canary-деплоя при строгом SLO-брейке | **Guardrailed Auto-Rollback** | Предсказуемая обратимая операция внутри детерминированного ранбука |
| Рестарт primary БД, DDL-миграции, отключение биллинга | **Только Human Approval** | Высокий blast radius и риск необратимой потери данных |

> [!WARNING]
> **Две скрытые угрозы AI-SRE (из CS146S W9a):**
> 1. *Monitoring gardening* — качество RCA ограничено чистотой вашей наблюдаемости. Если сервисы не размечены OpenTelemetry-спанами, агент будет уверенно галлюцинировать поверх мусорных логов.
> 2. *Новый вектор атак (Indirect Prompt Injection)* — AI-SRE читает внешние пользовательские ошибки, заголовки HTTP и сырые логи. Вредоносный `User-Agent` или текст исключения может содержать инъекцию, пытающуюся спровоцировать нежелательный вызов инструмента.

---

## 4. Проактивные и персональные агенты (CS329Z L19)

Фоновые coding-агенты пока остаются **реактивными** на уровне команды: нужен тикет, Slack-сообщение или алерт. В лекции 19 CS329Z (*Proactive Agents*, Diyi Yang) рассматривается следующий рубеж — **always-on проактивные агенты**, которые сами предугадывают потребность и вмешиваются *до* явного запроса.

К 2026 году для этого сложились 5 предпосылок: лучшее понимание намерений, длинные горизонты планирования, удешевление фонового инференса, доступ к почте/календарю/файлам через **MCP** и межсессионная память. В лекции приводится волна таких продуктов 2026 года: open-source **OpenClaw** (янв. 2026), Perplexity Computer, Gemini Spark, Siri AI, Grok Bot, Meta Muse, OpenAI dots, Anthropic Claude Duet.

### Цикл «Perceive → Model → Predict → Act» и корни в Mixed-Initiative

Исторически задача опирается на классические работы по HCI и теории управления: *теорему хорошего регулятора* (Conant & Ashby, 1970 — любой регулятор должен содержать модель управляемой системы), Finin's GUMS (1979), GOMS/KLM (1983), интерфейс-агентов (Maes & Kozierok, 1993) и **Mixed-Initiative Systems** Эрика Хорвица (1999) с его 12 принципами — от минимизации цены ошибочных догадок до оценки вероятности реальной цели пользователя $p = p(G \mid E)$.

Архитектурно проактивный агент строится вокруг четырёх фаз и критического **Interrupt Gate** (шлюза прерываний):

```mermaid
flowchart TD
    ENV["Среда (экран, почта, календарь, IDE, события)"] --> OBS["Perceive: Always-on Observer"]
    OBS -->|"Очищенные события"| MEM["Model: Память / GUM (пропозиции + confidence)"]
    MEM --> PRED["Predict: Next Action Prediction (NAP / LongNAP)"]
    PRED --> GATE{"Interrupt Gate: E[U_int] > E[U_silent]?"}
    GATE -- "Нет (молчать)" --> WAIT["Тихий лог и ожидание"]
    GATE -- "Да (помочь)" --> EXEC["Act: Execution Agent (Skills / MCP)"]
    EXEC --> FB["Обратная связь (принял / отклонил / поправил)"]
    FB --> MEM
```

### Математика решения: когда прерывать человека (GUMBO)

В работе **GUM / GUMBO** (Shaikh et al., UIST 2025) модель пользователя строится через LLM-пайплайн:
1. **Observe & Audit** — транскрипция скриншотов + проверка *contextual integrity* (приватности).
2. **Retrieve** — выборка похожих существующих пропозиций о пользователе.
3. **Propose & Revise** — добавление, слияние или обновление фактов (например, привычек, текущих проектов, приоритетов) с оценкой уверенности (*confidence*).

На оценке **3 600 писем от 18 участников** GUM показал точность выводов **76,2%**, причём кривая калибровки оставалась в консервативной (*under-confident*) зоне. На пользовательском тесте подсказок GUMBO **46%** предложений получили оценку $\ge 5$ из 7 (полезные), и **10%** — идеальные 7 из 7.

Чтобы не превратиться в раздражающую «Скрепку», GUMBO применяет формальное правило ожидаемой полезности (*Expected Utility*):

$$E[U_{\text{interrupt}}] = P(\tau) \cdot B + (1 - P(\tau)) \cdot (-C_{\text{FP}})$$

$$E[U_{\neg\text{interrupt}}] = P(\tau) \cdot (-C_{\text{FN}}) + (1 - P(\tau)) \cdot 0$$

где $P(\tau)$ — откалиброванная уверенность, что подсказка полезна; $B$ — выгода от помощи; $C_{\text{FP}}$ — цена ложного прерывания (отвлечение потока); $C_{\text{FN}}$ — цена пропущенной помощи. Условие срабатывания $E[U_{\text{interrupt}}] > E[U_{\neg\text{interrupt}}]$ алгебраически сводится к простому порогу:

$$P(\tau) > \frac{C_{\text{FP}}}{B + C_{\text{FP}} + C_{\text{FN}}}$$

В бэкенд-реальности во время глубокого дебаггинга $C_{\text{FP}}$ огромна (потеря рабочего контекста стоит 15–20 минут), поэтому порог $P(\tau)$ должен быть близок к $1$. Напротив, в окне простоя или в асинхронном утреннем дайджесте $C_{\text{FP}}$ стремится к нулю, и агент может быть смелее.

### Next Action Prediction, OpenClaw и локальный Coco

- **NAP / LongNAP** (Shaikh et al., COLM 2026) формализует предсказание будущих событий как $\mathcal{E}_{t+1:t+h} \sim p_\theta^\pi(\cdot \mid \mathcal{E}_{t-k:t})$ на датасете **NAPsack** (1 800 часов использования экрана, 1,9 млн скриншотов, 360K размеченных действий). Вариант с долгим контекстом и ретривалом **LongNAP** превзошёл базовые модели на **39,4%** — особенно на пользователях с устойчивыми паттернами работы.
- **OpenClaw** (популярная локально-облачная архитектура): always-on gateway на домашнем Mac mini (подключённый к Telegram/WhatsApp/iMessage) + инструкции, *Skills*, общие *MCP*-плагины и расписание автоматизаций, а сами вызовы LLM идут в облачный API по pay-per-use.
- **Coco** (*Deep Personalization*, Shao et al.): **двухагентная локальная архитектура**, разделяющая *Observer-агента* (дёшево и непрерывно следит за контекстом) и *Execution-агента* (тяжёлый запуск по требованию). В недельном исследовании ($N = 10$) дообучение по реакциям пользователя и эвристикам застревания (*повторные действия, ступор*) подняло macro-F1 тайминга с **0,199 до 0,515 (рост 2,59×)**. Для локального запуска **Qwen3.5-35B-A3B-FP8 на DGX Spark** применили *change-aware frame selection* (не прогонять неизменённые кадры) и *observation-first scheduling* со стабильным префиксом: **TTFT упал с 1,75 с до 0,94 с**, а **KV-cache hit rate вырос с 26,7% до 45,2%** (общая задержка 7,5 с, TTFT в режиме диалога до 2,8 с — укладывается в real-time требования Coco).

### Приватность и конфликт интересов проактивных систем

Чем шире контекст наблюдения, тем выше риск утечки. В CS329Z L19 сформулированы шесть главных проблем и инженерных контрмер:

| Угроза приватности | Суть проблемы | Инженерная контрмера |
| :--- | :--- | :--- |
| **Contextual privacy** | Перенос фактов из одного социального контекста в другой | Проверка *contextual integrity* до вывода или отправки |
| **Always-on observation** | Непрерывный сбор экрана, сообщений, локации, календаря | Минимальный захват и **on-device / локальная** обработка |
| **Bystander data** | В чатах и на экране присутствуют данные **третьих лиц** | Автоматическая редакция (redaction) данных посторонних |
| **Sensitive inference** | Неявный вывод чувствительных фактов (здоровье, финансы) | Жёсткий **opt-in** для чувствительных категорий |
| **Unprompted disclosure** | Отправка письма/сообщения не тому адресату | Явное подтверждение человеком перед внешним шарингом |
| **Prompt injection** | Команды, спрятанные в письме, чате или веб-странице | Строгая изоляция недоверенного контента (untrusted isolation) |

> [!NOTE]
> Фундаментальный открытый вопрос из CS329Z: **«Чей это агент?»** У локального агента вроде Coco/OpenClaw стимулы совпадают с вашими. У платформенного ассистента могут быть скрытые оптимизации на вовлечённость, удержание или покупки. Для бэкенд-архитектора это вопрос **доверия к контрольному слою**.

---

## 5. AI-Native команда, инфраструктурные шлюзы и экономика

Когда в компании начинают одновременно работать сотни интерактивных сессий и тысячи фоновых агентов, «дикий» доступ с ноутбуков напрямую к OpenAI/Anthropic и десяткам локальных MCP-серверов перестаёт работать. Возникают два обязательных слоя корпоративной платформы: **Enterprise MCP Portal** и **LLM / GenAI Gateway**.

### Enterprise MCP Portals: референсная архитектура Cloudflare

В своей референсной архитектуре (*Scaling MCP adoption*) Cloudflare решает хаос разрозненных MCP-конфигов с помощью Zero Trust:

1. **Единая входная точка (MCP Server Portals):** разработчики и агенты подключаются не к 40 случайным endpoint'ам, а к курируемому порталу за **Cloudflare Access** (SSO, MFA, проверка device posture). Используется *Enterprise-Managed Authorization (EMA)*: один вход в портале, доверенная цепочка к upstream-серверам.
2. **RBAC и WriteGuard:** политика **default-deny** на мутирующие операции. Механизмы вроде *WriteGuard* блокируют запись/удаление данных, если роль пользователя не разрешает мутацию. В downstream-сервисы пробрасывается делегированный токен пользователя (*Linked App Tokens* / `Cf-Access-Token`), чтобы целевое приложение применяло собственный нативный RBAC.
3. **Обнаружение Shadow MCP:** прокси-инспекция TLS/HTTP-трафика выявляет сигнатуры JSON-RPC и MCP-инициализации, позволяя находить и блокировать несанкционированные внешние MCP-серверы.
4. **Аудит и SIEM:** единый лог *кто → какой MCP-сервер → какой tool → с какими аргументами* стримится через Logpush в SIEM.
5. **Code Mode для MCP:** вместо загрузки сотен раздутых JSON-схем инструментов в контекстное окно портал схлопывает интерфейс всего к двум функциям — `search` и `execute` — исполняемым в изолированных **V8 Worker isolates**. По данным Cloudflare, это сокращает расход токенов на описания инструментов **до 94%**.

### Uber Engineering: Omni MCP, GenAI Gateway и урок «годовой бюджет за 4 месяца»

Опыт Uber в 2025–2026 годах стал главным корпоративным уроком FinOps для агентного кодинга:
- **Платформенный слой:** Uber построил **GenAI Gateway** (Go-прокси с OpenAI-совместимым API для роутинга, PII-редакции и атрибуции) и **MCP Gateway** с паттерном **Omni MCP**. Вместо дампа тысяч схем агент получает компактный набор мета-инструментов (`discover_server`, `discover_tools`, `get_tool_schema`) и **Response Projection** (вырезка лишних полей из JSON-ответов до попадания в контекст).
- **Кризис бюджета (апрель 2026):** после массового раскатывания Claude Code в конце 2025 года (~95% месячная вовлечённость инженеров) и внутренних лидербордов, непреднамеренно поощрявших *«tokenmaxxing»*, CTO Uber Praveen Neppalli Naga подтвердил, что компания **израсходовала весь годовой AI-бюджет за 4 месяца**. В отличие от фиксированной seat-лицензии автокомплита, агентные циклы создают переменный OpEx порядка **\$500–\$2 000 на инженера в месяц**.
- **Принудительные лимиты и управляемые дефолты:** Uber ввёл жёсткий потолок **\$1 500/мес на инженера на инструмент**, гранулярную атрибуцию по командам и задачам, а на уровне шлюза закрепил безопасные дефолты: авто-компактификация контекста на **400K токенов**, уровень рассуждений *medium* вместо *high* и ограничение набора загружаемых при старте MCP-инструментов.

> [!TIP]
> **Ловушка mid-session model routing (холодный KV/prompt cache).** На первый взгляд кажется выгодным переключить сессию с дорогой frontier-модели на дешёвую прямо в середине диалога для простого шага. На практике смена модели инвалидирует кэш префикса (**cold-cache prefill**): новая модель заново процессит все предыдущие ходы 1…k по полной цене. **Правило маршрутизации:** роутить по сложности **на старте сессии или отдельного изолированного саб-агента**, а не посреди длинной переписки.

### Software Taste: что остаётся уникально человеческим

В fireside-чате курса CS329Z **Andrew Ng** сформулировал разрыв, который не исчезает с ростом моделей:
- Агенты стремительно забирают **верифицируемые задачи** (реализовать спецификацию, портировать библиотеку, починить упавший тест, провести миграцию).
- Узкое место смещается в **задачи субъективного суждения без единственно верного ответа**: какую задачу вообще решать, где провести границы сервисов, какие архитектурные инварианты заложить, как спроектировать eval-набор и когда менять приоритет продукта.
- По оценке Эндрю Ына, технические знания об AI распространяются быстро, но **организационная трансформация** — перестройка команд, бюджетов и процессов под AI-native разработку — займёт около **десятилетия**. Именно сочетание архитектурного вкуса (*Software Taste*), строгих evals и культуры песочниц отличает сильную команду от команды, генерирующей дорогой технический долг.

---

## Практический разбор: архитектура и код

Ниже — минималистичный, но реалистичный каркас из трёх продакшн-блоков: гибридный **Blueprint-оркестратор** (в духе Stripe Minions + Ramp Inspect), **Interrupt Gate** по формуле ожидаемой полезности GUMBO и декларативная политика **LLM/MCP-шлюза** (в духе Uber + Cloudflare).

### 1. Гибридный Blueprint для фонового агента и GUMBO Interrupt Gate (Python)

```python
from dataclasses import dataclass, field
from typing import Protocol


class Sandbox(Protocol):
    def run(self, cmd: str) -> tuple[int, str]: ...
    def capture_ui_preview(self) -> str: ...  # Путь к скриншоту / артефакту


class AgentLoop(Protocol):
    def fix(self, task: str, feedback: str) -> None: ...


@dataclass
class ProofBundle:
    tests_passed: bool
    lint_passed: bool
    diff_lines: int
    attempts: int
    artifacts: list[str] = field(default_factory=list)


def run_minion_blueprint(
    task: str,
    sandbox: Sandbox,
    agent: AgentLoop,
    max_attempts: int = 3,
    max_diff_lines: int = 400,
) -> tuple[str, ProofBundle]:
    """
    Гибридный пайплайн: детерминированные шаги (линт/тесты/policy)
    оборачивают ограниченный агентский цикл. Не тратим токены на рутину.
    """
    feedback = ""
    artifacts: list[str] = []

    for attempt in range(1, max_attempts + 1):
        # 1. Агентный узел: только правка кода по задаче или ошибке CI
        agent.fix(task=task, feedback=feedback)

        # 2. Детерминированные узлы: линт, типы, тесты
        lint_rc, lint_out = sandbox.run("ruff check . && mypy src/")
        test_rc, test_out = sandbox.run("pytest -q --maxfail=3")
        diff_rc, diff_stat = sandbox.run("git diff --numstat")
        diff_lines = sum(
            int(parts[0]) + int(parts[1])
            for line in diff_stat.splitlines()
            if len(parts := line.split("\t")) >= 2 and parts[0].isdigit()
        )

        if lint_rc == 0 and test_rc == 0:
            # 3. Защита от «раздутого» PR (review bottleneck guard)
            if diff_lines > max_diff_lines:
                return "ESCALATE_LARGE_DIFF", ProofBundle(
                    True, True, diff_lines, attempt, artifacts
                )
            artifacts.append(sandbox.capture_ui_preview())
            return "OPEN_REVIEW_READY_PR", ProofBundle(
                True, True, diff_lines, attempt, artifacts
            )

        feedback = f"Attempt {attempt} failed.\nLINT:\n{lint_out[-1500:]}\nTEST:\n{test_out[-2500:]}"

    return "ESCALATE_TO_HUMAN", ProofBundle(False, False, 0, max_attempts, artifacts)


def should_interrupt(
    p_useful: float,
    benefit: float = 1.0,
    cost_fp: float = 4.0,   # В глубоком фокусе цена ложного пинга высока
    cost_fn: float = 0.5,
) -> bool:
    """Формула ожидаемой полезности GUMBO (CS329Z L19, slide 27)."""
    e_interrupt = p_useful * benefit + (1.0 - p_useful) * (-cost_fp)
    e_silent = p_useful * (-cost_fn)
    return e_interrupt > e_silent
```

### 2. Политика корпоративного LLM/MCP Gateway (YAML)

```yaml
gateway:
  name: corp-ai-gateway
  defaults:
    # Управляемые дефолты по мотивам кейса Uber (апрель 2026)
    auto_compaction_tokens: 400000
    reasoning_effort: "medium"
    routing_policy: "per-session"       # Не переключаем модель в середине сессии (cache!)
    startup_mcp_mode: "omni-discovery"  # Мета-инструменты вместо дампа всех схем

  budgets:
    per_engineer_monthly_usd: 1500
    hard_cap_action: "downgrade_or_block_with_escalation"
    attribution_tags: ["team_id", "repo", "trigger_type", "pr_id"]

  models:
    background_migrations: "sonnet-class"
    simple_ci_lint_fix: "fast-small-class"
    architecture_review: "frontier-reasoning-class"

mcp_portal:
  auth: "sso-mfa-device-posture"        # Аналог Cloudflare Access + EMA
  shadow_mcp_detection: "block_and_alert"
  write_guard:
    default_policy: "deny"
    allow_read: ["github", "datadog", "sentry", "launchdarkly"]
    require_human_approval:
      - "db_execute_ddl"
      - "k8s_restart_primary"
      - "prod_deploy_promote"
  audit_sink: "siem-logpush"
```

---

## Подводные камни, trade-offs и режимы отказа

| Режим отказа | Как проявляется | Митигация |
| :--- | :--- | :--- |
| **PR Review Flood (AI Slop)** | Агенты открывают 50 PR в день, ревьюеры выгорают и начинают жать *LGTM* не глядя | Жёсткие пороги CI, лимит `max_diff_lines`, обязательный `ProofBundle` (логи, скриншоты), оценка revert rate |
| **Open-Loop Hallucination** | Агент рапортует «готово», но не запускал миграцию/интеграционные тесты | Зеркальные эфемерные песочницы (Modal/EC2/E2B) + запрет на открытие PR при красном локальном прогоне |
| **Tokenmaxxing & Budget Burn** | Бесконечные циклы ретраев и лидерборды по числу токенов сжигают бюджет за квартал | Per-team/per-engineer caps, `max_attempts`, авто-компактификация, атрибуция к **смерженным PR**, а не к токенам |
| **Cold-Cache Model Routing** | «Экономный» роутинг посреди длинной сессии удваивает счёт за prefill | Маршрутизация на старте задачи или в изолированного саб-агента с чистым контекстом |
| **Shadow MCP & Over-privileged Tools** | Инженеры подключают личные неаудируемые MCP-серверы; агент ломает прод-БД | Единый MCP Portal, default-deny `WriteGuard`, делегированные пользовательские токены, инспекция трафика |
| **Alert / Proactive Fatigue** | Проактивный агент дёргает разработчика каждые 5 минут — его отключают в первый день | Порог ожидаемой полезности GUMBO с высоким $C_{\text{FP}}$ в состоянии потока + обучение на отказах (Coco) |
| **Prompt Injection через логи** | Вредоносный stack trace / HTTP header управляет действиями AI-SRE | Read-only по умолчанию для триажа, изоляция недоверенных полей, явный human approval на мутации |

---

## Ключевые выводы (Cheat Sheet)

- **Побеждает платформа, а не промпт.** Опыт Spotify (Backstage/Fleet Management), Stripe (EC2 devboxes/Sorbet) и Ramp (Modal VMs) доказывает: скорость фоновых агентов определяется зрелостью ваших тестов, типов, песочниц и CI.
- **Гибридная оркестрация (Blueprints) бьёт «чистый ReAct».** Оборачивайте недетерминированные LLM-шаги в детерминированный граф: линтеры, сборка, лимиты диффа и `git push` должны выполняться обычным кодом.
- **«Prove your work» снимает бутылочное горлышко ревью.** Агент должен сдавать не сырой дифф, а пакет доказательств: зелёные тесты, логи, телеметрию и визуальные превью для фронтенда.
- **В продакшне 70% работы — эксплуатация.** AI-SRE ускоряет сбор доказательств по четырём золотым сигналам и снижает MTTR, но требует чистого OpenTelemetry (*monitoring gardening*) и жёстких границ человеческого аппрува.
- **Проактивность — это задача калибровки тайминга.** Используйте правило ожидаемой полезности $P(\tau) > \frac{C_{\text{FP}}}{B + C_{\text{FP}} + C_{\text{FN}}}$, двухагентное разделение *Observer / Execution* и контрмеры приватности (особенно для *bystander data*).
- **Агентный кодинг — переменный OpEx, а не seat-лицензия.** Централизуйте доступ через **Enterprise MCP Portals** (RBAC, `WriteGuard`, аудит, `Code Mode` / `Omni MCP`) и **LLM Gateways** (управляемые дефолты, жёсткие бюджеты, роутинг по сессиям).
- **Узкое место возвращается к Software Taste.** Когда стоимость генерации кода падает, главная ценность Senior-инженера — выбор задачи, инварианты архитектуры, качество evals и организационная перестройка команды.

---

## Первоисточники и что почитать дальше

- **Spotify Engineering (Honk Series):**
  - [1,500+ PRs Later: Spotify's Journey with Our Background Coding Agent (Part 1)](https://engineering.atspotify.com/2025/11/spotifys-background-coding-agent-part-1)
  - [Background Coding Agents: Context Engineering (Part 2)](https://engineering.atspotify.com/2025/11/background-coding-agents-context-engineering)
  - [Predictable Results Through Strong Feedback Loops (Part 3)](https://engineering.atspotify.com/2025/12/background-coding-agents-predictable-results-through-strong-feedback-loops)
  - [Supercharging Downstream Consumer Dataset Migrations (Part 4)](https://engineering.atspotify.com/2026/04/background-coding-agents-supercharging-downstream-consumer-dataset-migrations)
- **Stripe Dev Blog:**
  - [Minions: Stripe's one-shot, end-to-end coding agents (Part 1)](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents)
  - [Minions: Stripe's one-shot, end-to-end coding agents (Part 2)](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2)
- **Ramp Builders & Open Source Factories:**
  - [Ramp: Why We Built Our Background Agent (Inspect)](https://builders.ramp.com/post/why-we-built-our-background-agent)
  - [LangChain Open SWE (GitHub)](https://github.com/langchain-ai/open-swe)
  - [Warp: Introducing Oz — Orchestration Platform for Cloud Agents](https://www.warp.dev/blog/introducing-oz-the-orchestration-platform-for-cloud-agents)
  - [Warp: Introducing Warp Factories](https://www.warp.dev/blog/introducing-warp-factories-open-flexible-infrastructure-for-building-your-software-factory)
- **Enterprise MCP, Gateways и FinOps:**
  - [Cloudflare: Scaling MCP Adoption (Enterprise Reference Architecture)](https://blog.cloudflare.com/enterprise-mcp/)
  - Uber Engineering: *GenAI Gateway* и *Designing MCP Gateway (Omni MCP)* (`uber.com/blog`)
- **Проактивные агенты (CS329Z L19):**
  - [OpenClaw on Demand (Hugging Face Blog)](https://huggingface.co/blog/chansung/openclaw-on-demand)
  - [Anthropic: Building Always-On Agents](https://claude.com/resources/articles/building-always-on-agents)
  - [Coco: Collaborative Agents (GitHub)](https://github.com/collaborative-agents/coco) и [Deep Personalization (NVIDIA Labs)](https://nvlabs.github.io/deep-personalization/)
  - Shaikh et al. (UIST 2025): *Creating General User Models from Computer Use* (GUM / GUMBO); Shaikh et al. (COLM 2026): *Learning Next Action Predictors from Human-Computer Interaction* (NAP / LongNAP).
- **AI DevOps & SRE:** материалы гостевой лекции Resolve AI (CS146S Fall 2025, W9a, [themodernsoftware.dev](https://themodernsoftware.dev/)).
