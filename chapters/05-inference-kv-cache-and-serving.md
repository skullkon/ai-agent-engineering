# Глава 05. Инференс, KV-cache и production serving

*Почему один токен стоит в десятки раз дороже другого, как пропускная способность HBM диктует SLO и как идеи виртуальной памяти ОС превращают хрупкий прототип в продакшн-кластер на vLLM и SGLang.*

**Источники:** CS336 `lecture_10.py` (Inference, Arithmetic Intensity, KV-cache, GQA/MLA, Quantization, Speculative Decoding, Continuous Batching, PagedAttention), CS329Z `lecture02.pdf` (Constrained Decoding, Structured I/O, KV-cache invalidation).

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Prefill** (`compute-bound`) и **Decode** (`memory-bound`) ведут себя как два разных сервиса: рост батча лечит только MLP, а `attention` на декоде навсегда упёрт в шину HBM (`< 1 FLOP/byte`).
> - Вы научитесь точно считать **KV-cache** для MHA, GQA и DeepSeek MLA (с учётом `mla_rope_dim = 64`), чтобы не ловить OOM и скачки задержки от вытеснения запросов (`preemption`).
> - Разберём **PagedAttention**, **RadixAttention**, **DistServe**, **Speculative Decoding** (на примере 2 токенов), квантизацию (`FP8`, `GPTQ`, `AWQ`) и **Constrained Decoding** (`Outlines`, `XGrammar`).
> - В конце — калькулятор ёмкости GPU на Python, рабочий конфиг и команда запуска vLLM, клиент со Structured Outputs и шпаргалка деплоя.

---

## Почему инференс — это постоянный OpEx, а не stateless-API

Претрейн — разовая капитальная затрата (**CapEx**). Инференс — бесконечный операционный расход (**OpEx**), который платится на каждом запросе пользователя, шаге агента, прогоне evals и даже внутри RL-цикла. В Stanford CS336 отмечают показательный масштаб: [DeepSeek-V4](https://arxiv.org/abs/2606.19348) обучался на $32\text{T}+$ токенов, а один провайдер вроде OpenAI обрабатывает порядка $8.6\text{T}$ токенов *в день* — за четыре дня живого трафика сжигается больше токенов, чем на весь претрейн.

По привычным категориям бэкенда serving LLM гораздо ближе к **СУБД и планировщику ОС**, чем к stateless-микросервису:

- **Prefill** (параллельное чтение промпта) похож на тяжёлый аналитический `SEQ SCAN`: упирается в вычислительные ядра и отлично параллелится.
- **Decode** (генерация по 1 токену) похож на обход связного списка с кэш-миссами: на каждый новый токен заново тянутся десятки гигабайт весов и истории из HBM (**memory-bandwidth bound**).
- **KV-cache** — материализованное состояние каждой активной сессии в самой дорогой памяти (HBM GPU). Потерять префикс KV-кэша в агенте — всё равно что сбросить `buffer pool` Postgres перед пиком трафика. *(Граница аналогии: в отличие от страниц таблицы БД, KV-кэш растёт линейно с длиной каждого ответа и не делится между произвольными строками — только по точному совпадению префикса.)*
- **Batching и scheduler** — аналог connection pooler и планировщика потоков между жёсткими p95/p99 SLO и утилизацией железа.

---

## SLO-метрики инференса: что на самом деле мерить

Для обычного REST API хватает `p95/p99 latency` и `RPS`. Для стримингового API задержку старта и скорость чтения пользователь ощущает отдельно:

| Метрика | Определение | Чем определяется | Кому критична |
| :--- | :--- | :--- | :--- |
| **TTFT** (Time To First Token) | Время от отправки запроса до прихода первого токена | **Prefill** + очередь scheduler + сеть | Чат, автокомплит, голосовой UI, интерактивные агенты |
| **TPOT / ITL** (Time Per Output Token / Inter-Token Latency) | Среднее время между соседними токенами после первого | Скорость **decode** (HBM bandwidth, батч, длина KV-кэша) | Плавность чтения (~50–100 мс/токен), многошаговые агенты |
| **E2E Latency** | $\text{TTFT} + (T_{\text{out}} - 1) \cdot \text{TPOT}$ | Обе фазы + паузы на tool calls | Синхронные вызовы без стриминга, SLA микросервисов |
| **Throughput** (`tok/s`) | Суммарные токены в секунду на GPU/кластер | Размер батча $B$, утилизация HBM и Tensor Cores | Оффлайн-индексация, суммаризация логов, генерация RL rollouts |
| **Goodput** (`SLO-passing req/s`) | Максимум RPS, где доля запросов, уложившихся *и* в TTFT, *и* в TPOT SLO, не ниже порога (напр. 99%) | Баланс prefill/decode, admission control | Планирование ёмкости продакшна (DistServe) |

> [!TIP]
> Не гонитесь за сырым `throughput` в вакууме. Раздуть батч до небес и получить рекордные `tok/s` легко — но `TTFT` и `TPOT` улетят в секунды. Главная метрика продакшна — **goodput** при контракте вида `p95 TTFT < 500 ms` и `p95 TPOT < 40 ms`.

---

## Физика Prefill vs Decode и стена памяти (Arithmetic Intensity)

Чтобы увидеть, почему генерация одного токена неэффективна для GPU, считаем **арифметическую интенсивность** (FLOP на каждый байт, прочитанный/записанный в HBM). Для **NVIDIA H100 SXM5** (`989 TFLOP/s` BF16, `3.35 TB/s` HBM3) точка перегиба:

$$I_{\text{H100}} = \frac{989 \times 10^{12}}{3.35 \times 10^{12}} \approx 295\text{ FLOP/byte}.$$

Ниже `295` — **memory-bound** (ядра ждут HBM). Выше — **compute-bound** (упор в вычисления). *(Сводная иллюстрация обеих фаз вместе с раскладкой блоков `PagedAttention` приведена ниже, в разделе про `PagedAttention`.)*

### Расчёт из первых принципов (CS336 Lecture 10)

Обозначения во всей главе: $B$ — размер батча, $S$ — длина последовательности (число прошлых токенов), $T$ — число новых токенов на шаге, $D$ — скрытая ширина модели, $F$ — ширина MLP ($\approx 3\text{–}4D$), $n_{\text{layers}}$ — число слоёв трансформера, точность BF16 (`2` байта/элемент).

- **Слои MLP (SwiGLU, три матрицы $W_{\text{up}}, W_{\text{gate}}, W_{\text{down}}$):** $6BTDF$ FLOPs и $4BTD + 4BTF + 6DF$ байт. Когда $BT \ll D, F$ (типичный `decode`), доминирует чтение весов $6DF$:
  $$I_{\text{MLP}} = \frac{6BTDF}{4BTD + 4BTF + 6DF} \approx BT.$$
- **Слои Attention (FlashAttention, без записи матрицы $S\times T$ в HBM):** $4BSTD$ FLOPs и $4BSD + 4BTD$ байт:
  $$I_{\text{attn}} = \frac{4BSTD}{4BSD + 4BTD} = \frac{ST}{S + T}.$$

| Фаза | Условие | $I_{\text{MLP}}$ | $I_{\text{attn}}$ | Режим на H100 ($I_{\text{ridge}} = 295$) |
| :--- | :--- | :--- | :--- | :--- |
| **Prefill** | $T = S$ (весь промпт разом) | $B \cdot S$ | $S / 2$ | **Compute-bound** (при $S=1024, B=1$ уже $I_{\text{attn}} = 512 > 295$) |
| **Decode** | $T = 1$ (1 токен за шаг) | $B$ (растёт с батчем) | $\frac{S}{S+1} < 1$ | **Memory-bound** (attention не лечится батчингом) |

В **MLP** все запросы батча делят *одни и те же* веса — при $B > 295$ он уходит в compute-bound. В **Attention** у каждого запроса *свой* KV-cache, поэтому рост $B$ вообще не поднимает интенсивность внимания.

### Trade-off батчинга: latency против throughput

Расчёт из CS336 `lecture_10.py` для **Llama 2 13B** ($S=1024, D=5120, F=13824, N=40, d_{\text{head}}=128, n_{\text{layers}}=40, V=32000$) на одной H100 (80 GB, $3.35\text{ TB/s}$) в идеальном memory-bound режиме *(в этой таблице указаны десятичные `GB` = $10^9$ B, чтобы деление на пропускную способность HBM3 $3.35\times 10^{12}$ B/s сходилось напрямую; в разделе расчёта ёмкости KV-кэша ниже используются двоичные `GiB` = $1024^3$ B)*:

$$\text{latency} = \frac{\text{bytes}(\text{weights}) + B \cdot \text{bytes}(\text{KV}_{\text{seq}})}{\text{bandwidth}}, \qquad \text{throughput} = \frac{B}{\text{latency}}.$$

| Архитектура | Batch $B$ | Параметры (BF16) | KV-cache ($S=1024$) | Всего памяти | Latency (мс/токен) | Throughput (`tok/s`) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| MHA ($K = 40$) | 1 | 26.03 GB | 0.84 GB | 26.87 GB | 8.02 | 124.7 |
| MHA ($K = 40$) | 64 | 26.03 GB | 53.69 GB | 79.72 GB | 23.80 | 2 689.5 |
| MHA ($K = 40$) | 256 | 26.03 GB | 214.75 GB | **240.78 GB (OOM)** | 71.87 | 3 561.8 |
| GQA-5 ($K = 8$) | 1 | 22.68 GB | 0.17 GB | 22.84 GB | 6.82 | 146.7 |
| GQA-5 ($K = 8$) | 64 | 22.68 GB | 10.74 GB | 33.41 GB | 9.97 | 6 416.7 |
| GQA-5 ($K = 8$) | 256 | 22.68 GB | 42.95 GB | 65.63 GB | 19.59 | **13 068.2** |

Переход от MHA к GQA (`5:1`) сжал и KV-кэш в 5 раз, и матрицы $W_K, W_V$ (минус `3.35 GB`). При `B=256` модель влезает в одну H100 и даёт **`4.86×` больше throughput** с меньшей задержкой (`19.59` против `23.80` мс/токен), чем MHA при `B=64`.

### Disaggregated Prefill / Decode (DistServe)

Если мешать prefill и decode на одной GPU, один промпт на 16K токенов монополизирует ядра на сотни миллисекунд — остальные стримы ловят фриз по TPOT (*prefill-decode interference*).

**DistServe** ([arXiv:2401.09670](https://arxiv.org/abs/2401.09670)) разводит кластер на два пула: **Prefill Pool** (под низкий TTFT) и **Decode Pool** (под высокий goodput и TPOT). Готовый KV-кэш летит между ними по `NVLink` / `RDMA InfiniBand` (тот же принцип в Splitwise, NVIDIA Dynamo, SGLang PD и vLLM disagg).

```mermaid
flowchart TD
    C["Клиенты (API / Агенты)"] --> R["SLO Router (admission + prefix hash)"]
    R -->|"miss или частичный hit (нужен досчёт хвоста)"| P["Prefill Pool (Compute-bound GPU, low TTFT)"]
    P -->|"KV-cache (NVLink / RDMA)"| D["Decode Pool (Memory-bound GPU, high batch)"]
    R -.->|"Полный cache hit по префиксу"| D
    D -->|"Token stream (SSE)"| C
```

*Пунктирная ветка срабатывает только при **полном** попадании в префикс; при частичном hit запрос всё равно идёт в Prefill Pool, чтобы досчитать не закэшированный хвост.*

---

## Точный расчёт памяти KV-cache: MHA vs GQA vs MLA

Для стандартного трансформера с раздельным хранением ключей и значений объём KV-кэша в байтах (единицы в таблице ниже — двоичные `KiB` / `MiB` / `GiB` по степеням `1024`):

$$\text{KV}_{\text{bytes}} = 2 \cdot n_{\text{layers}} \cdot n_{\text{kv\_heads}} \cdot d_{\text{head}} \cdot S \cdot B \cdot b_{\text{elem}},$$

где $n_{\text{layers}}$ — число слоёв, $S$ — длина последовательности, $B$ — число запросов, $b_{\text{elem}}$ — байт на элемент (`2` для BF16/FP16, `1` для FP8/INT8).

Сравним **модель класса 70B** ($n_{\text{layers}} = 80$, $n_q = 64$, $d_{\text{head}} = 128$, как Llama 3 70B):

- **MHA** ($n_{kv} = 64$): $2 \times 80 \times 64 \times 128 \times 2 = 2\,621\,440\text{ B/tok} = 2.50\text{ MiB/tok}$.
- **GQA-8** ($n_{kv} = 8$): $327\,680\text{ B/tok} = 0.3125\text{ MiB/tok}$ (`8×` меньше).
- **MLA** (DeepSeek-V2/V3/R1, [arXiv:2405.04434](https://arxiv.org/abs/2405.04434)): вместо отдельных $K$ и $V$ в кэш пишется **один латентный вектор** $c_t^{KV}$ (`512`) плюс отдельный вектор **RoPE** (вращательного позиционного ключа) $k_t^R$ (`64`) — итого **`576` чисел на слой**. При `80` слоях (нормализованно к 70B): $92\,160\text{ B/tok} = 90\text{ KiB/tok}$. В реальном DeepSeek-V3/R1 (`61` слой): $70\,272\text{ B/tok} \approx 68.6\text{ KiB/tok}$.

*(База сравнения: `28.4×` здесь посчитано против **64-голового MHA** класса Llama-3-70B; против **128-голового MHA** самого DeepSeek-V3 экономия составляет **`~57×`** при тех же `576` элементах на слой и `8.58 GiB` на контексте `128K`.)*

| Конфигурация | Байт / токен | MiB / токен | $S=8\text{K}, B=1$ | $S=128\text{K}, B=1$ | $S=8\text{K}, B=32$ |
| :--- | :---: | :---: | :---: | :---: | :---: |
| MHA ($n_{kv}=64$, BF16) | 2 621 440 | 2.500 | 20.00 GiB | 320.00 GiB | 640.00 GiB |
| GQA-8 ($n_{kv}=8$, BF16) | 327 680 | 0.313 | 2.50 GiB | 40.00 GiB | **80.00 GiB** |
| GQA-8 ($n_{kv}=8$, FP8 KV) | 163 840 | 0.156 | 1.25 GiB | 20.00 GiB | 40.00 GiB |
| MLA-norm ($n_{\text{layers}}=80$, `576`, BF16) | 92 160 | 0.088 | 0.70 GiB | 11.25 GiB | 22.50 GiB |
| MLA DeepSeek-V3 ($n_{\text{layers}}=61$, `576`, BF16) | 70 272 | 0.067 | 0.54 GiB | 8.58 GiB | 17.16 GiB |

В `BF16` сама `70B`-модель занимает `~140 GB` (`~130 GiB`). На паре H100 (`160 GB` / `~149 GiB`) под KV-кэш остаётся около `19 GiB`, поэтому даже один `128K`-запрос `GQA-8` (`40.00 GiB`) даёт OOM. В продакшне память расширяют шардированием/квантизацией (`TP=4–8`, `FP8` KV) или архитектурами, которые не хранят полный KV на каждом слое и каждом токене:

| Приём | Как экономит KV-кэш | Примеры |
| :--- | :--- | :--- |
| **CLA** (*Cross-Layer Attention*) | Соседние слои делят один KV вместо своих копий | Исследовательские/спец. сборки |
| **Sliding Window** | Кэширует только последние `W` токенов; старые вытесняются | Mistral 7B, Gemma 3 |
| **SSM-гибриды** | Заменяет часть слоёв внимания рекуррентным состоянием фиксированного размера | `Mamba-2`, `GatedDeltaNet`-гибриды |
| **Разрежённое / сжатое внимание** | Сжимает историю и индексирует только релевантные блоки (на контексте `1M` — ~10% KV от DeepSeek-V3.2) | DeepSeek-V4: `CSA` / `HCA` / `DSA` ([arXiv:2606.19348](https://arxiv.org/abs/2606.19348)) |

---

## Управление динамическим трафиком: Continuous Batching, PagedAttention и RadixAttention

Живой трафик хаотичен: запросы приходят в разное время, разной длины, но часто делят длинный общий префикс (system prompt + JSON-схемы tools + RAG).

### Continuous Batching (Orca) и Chunked Prefill (Sarathi-Serve)

При **static batching** батч ждёт, пока *самый длинный* запрос сгенерирует **`EOS`** (*End Of Sequence* — спецтокен окончания ответа); короткие простаивают с padding.

- **Continuous batching (Orca):** пересобирает батч на *каждом* шаге генерации. Завершившийся запрос сразу отдаёт слот следующему из очереди.
- **Chunked prefill (Sarathi-Serve, [arXiv:2403.02310](https://arxiv.org/abs/2403.02310)):** режет длинный промпт (напр. 8192 токена) на чанки (по 512) и подмешивает в decode-батч — стримы не замирают и без разделения кластера.

### PagedAttention (vLLM): виртуальная память для GPU

Наивный аллокатор резервировал непрерывный буфер `max_model_len` под каждый запрос — до 60–80% HBM уходило впустую из-за внутренней и внешней фрагментации ([arXiv:2309.06180](https://arxiv.org/abs/2309.06180)). **PagedAttention** вводит paging:

- Логический KV-кэш режется на фиксированные блоки (обычно `16`–`32` токена).
- **Block Table** отображает логические блоки на любые физические фреймы HBM (внешняя фрагментация падает до нуля).
- **Copy-on-Write (CoW):** при генерации `n=4` вариантов (Best-of-N / beam search) блоки промпта делятся по `refcount` и копируются только при записи хвоста.

![Схема фаз Prefill и Decode и архитектура PagedAttention для управления KV-кэшем](../assets/images/02-inference-kv-cache.png)
*Иллюстрация 1. Сверху — фазы `Prefill` (compute-bound, TTFT) и `Decode` (memory-bound, TPOT); снизу — отображение логических блоков `Shared Prefix` / `Req A` / `Req B` через `Block Table` в несмежные физические фреймы HBM. Бейдж «Zero Fragmentation» означает отсутствие **внешней** фрагментации: хвост внутри последнего неполного блока (16–32 токена) по-прежнему остаётся внутренней фрагментацией.*

### Prefix Caching и RadixAttention (SGLang)

В агентах 80–95% входных токенов повторяются. **Automatic Prefix Caching (vLLM)** хеширует полные блоки и переиспользует их. **RadixAttention (SGLang)** ([arXiv:2312.07104](https://arxiv.org/abs/2312.07104)) хранит KV-блоки в **сжатом префиксном дереве (Radix Tree)**: активные ветки защищены `ref > 0`, а неиспользуемые кэш-листья (`ref=0`) вытесняются по **LRU** (*Least Recently Used*).

```mermaid
flowchart TD
    Root["Radix Root (пустой префикс)"] --> Sys["System Prompt + Tools (2048 tok, ref=3)"]
    Sys --> Turn1["Диалог A: Ход 1 (1500 tok, ref=1)"]
    Sys --> RagB["Запрос B: RAG-док #42 (3000 tok, ref=1)"]
    Turn1 --> Turn2a["Диалог A: Ветка 1 (tool call, ref=0, LRU)"]
    Turn1 --> Turn2b["Диалог A: Ветка 2 (retry, ref=1)"]
```

> [!WARNING]
> **Ловушка из CS329Z (`lecture02.pdf`): не инвалидируйте KV-cache.** Вставить `timestamp`, `request_id` или пересортировать tools в начале system prompt — значит сломать совпадение префикс-хэшей с первого изменённого токена и заставить движок пересчитывать KV-кэш всего хвоста (меняются и последующие позиции RoPE). Статичный префикс — в начало; вся динамика — строго в хвост (`append-only`).

---

## Speculative Decoding: почему проверка почти бесплатна

Пока батч мал, проверка $\gamma$ токенов за один forward pass стоит примерно столько же чтения весов из HBM, сколько генерация `1` токена. **Speculative Decoding** даёт **$1.5\text{–}3\times$ ускорение без потери качества (*lossless*)**:

1. Лёгкая **draft-модель** $p$ (1B–8B) предлагает $\gamma$ черновых токенов (`4–8` шт.).
2. Большая **target-модель** $q$ (70B) проверяет **все $\gamma$ токенов параллельно** за *один* forward pass.
3. Модифицированный **rejection sampling**: каждый токен $x_i$ принимается с вероятностью $\min(1, q(x_i)/p(x_i))$. На первом отклонении остаток добирается из $\max(q - p, 0)$.

### Конкретный числовой пример на 2 токенах

Пусть словарь — всего `{A, B}`. Черновая модель даёт $p = [0.8, 0.2]$ (переоценивает `A`), а целевая хочет $q = [0.5, 0.5]$:

- **Если draft предложил `A` (вероятность `0.8`):** принимаем с $\min(1, 0.5 / 0.8) = \mathbf{0.625}$ (отклоняем с `0.375`).
- **Если draft предложил `B` (вероятность `0.2`):** принимаем с $\min(1, 0.5 / 0.2) = \mathbf{1.0}$.
- **При отклонении** сэмплируем из нормированного $\max(q - p, 0) = [0, 0.3] \to [0, 1.0]$ (всегда `B`).
- **Итоговые вероятности:** $P(A) = 0.8 \times 0.625 = \mathbf{0.50} = q(A)$, $P(B) = 0.2 \times 1.0 + (0.8 \times 0.375) \times 1.0 = \mathbf{0.50} = q(B)$. Распределение тождественно целевой модели.

В продакшне вместо отдельной draft-модели популярны: **Medusa** ([arXiv:2401.10774](https://arxiv.org/abs/2401.10774), головы поверх target), **EAGLE / EAGLE-2/3** ([arXiv:2401.15077](https://arxiv.org/abs/2401.15077), 1-слойная голова от скрытых признаков) и **N-gram / Prompt Lookup** (бесплатное копирование из промпта, идеально для кода и RAG).

---

## Квантизация: сжимаем веса и KV-cache

Уменьшение весов и KV-кэша в 2–4 раза почти линейно ускоряет `decode` на малых батчах и расширяет доступный батч. Аффинная схема: $x_q = \text{round}(x / s) + z$, $\hat{x} = (x_q - z) \cdot s$, где `s` (*scale*) и `z` (*zero point*) считают на весь тензор (*per-tensor*), на канал (*per-channel*) или на группу весов (например, `128`).

*Числовой пример:* пусть вес $x = 0.173$, шаг $s = 0.01$, сдвиг $z = 0$ (симметричная схема). Тогда $x_q = \text{round}(0.173 / 0.01) = 17$, а восстановленное значение $\hat{x} = 17 \times 0.01 = 0.17$ (ошибка округления $-0.003$). На миллионах параметров такие мелкие сдвиги складываются — поэтому критичные каналы и выбросы защищают.

| Формат | Байт / эл. | Где применяется | Trade-off |
| :--- | :---: | :--- | :--- |
| **FP32** | 4.0 | Состояния оптимизатора, master weights | Избыточен для инференса |
| **BF16 / FP16** | 2.0 | Эталон инференса (базовый вариант) | Лучшая точность, но `2×` HBM |
| **FP8 (E4M3)** | 1.0 | Нативные Tensor Cores H100/B200 (веса + актив. + KV) | Почти без потерь на 70B+, `~1.6–2×` быстрее |
| **INT8 (W8A8)** | 1.0 | Старые GPU (A100/L4), KV-кэш | Чуть хуже FP8 на выбросах активаций (требует **SmoothQuant** — перенос масштаба выбросов в веса) |
| **INT4 / FP4 (W4A16)** | 0.5 | Memory-bound serving и локальный запуск | `4×` меньше памяти, заметнее просадка без калибровки |

Популярные методы **PTQ** (квантизация *после* обучения, без повторного обучения):

- **GPTQ** ([arXiv:2210.17323](https://arxiv.org/abs/2210.17323)): использует приближение **гессиана** (матрицы вторых производных ошибки по калибровочным данным — она показывает, какие веса сильнее всего портят выход при округлении), чтобы компенсировать ошибку в соседних весах.
- **AWQ** ([arXiv:2306.00978](https://arxiv.org/abs/2306.00978)): защищает масштабированием **0.1–1% критических каналов весов**, попадающих на крупные активации — сильное сжатие (`~4×` памяти, `~3.2×` скорости) без обвала perplexity.

---

## Стратегии декодирования и Structured Outputs (Constrained Decoding)

Продакшн-бэкенд не может надеяться, что модель «не забудет закрыть фигурную скобку» в tool call. На выходе модели вектор логитов $z \in \mathbb{R}^{|V|}$ превращается в вероятности:

$$P(y_t = i \mid y_{<t}) = \frac{\exp(z_i / \tau)}{\sum_j \exp(z_j / \tau)}$$

- **Temperature $\tau$:** при $\tau \to 0$ — детерминированный `greedy` (оптимум для JSON и фактов); $\tau \in [0.6, 1.0]$ — разнообразие (код, reasoning rollouts, Best-of-N).
- **Top-$k$** оставляет $k$ лидеров (не гибок к форме распределения); **Top-$p$ (nucleus)** оставляет минимальный префикс с суммой вероятностей $\ge p$.

**Constrained Decoding** накладывает маску $M_t \in \{0, -\infty\}^{|V|}$ до `softmax`, обнуляя все токены, нарушающие грамматику:

1. **FSM (конечный автомат)** — **Outlines** ([arXiv:2307.09702](https://arxiv.org/abs/2307.09702)) и SGLang FSM: компилирует regex / простую схему в автомат с микросекундным поиском. Слабое место — вложенные рекурсивные структуры.
2. **CFG / Pushdown Automaton** (**автомат со стеком**, умеющий проверять вложенные скобки и рекурсивные JSON) — **XGrammar** ([arXiv:2411.15100](https://arxiv.org/abs/2411.15100)): кэширует маски *context-independent* токенов и считает *context-dependent* часть на CPU **в параллель** с текущим шагом GPU (почти нулевой оверхед).

> [!IMPORTANT]
> **Скрытая ловушка:** грамматика гарантирует *синтаксис*, но не *истинность*. Если схема требует `{"amount": number}`, а данных нет, модель выдумает `0` или `999`. Всегда оставляйте явный escape hatch (`null` / `status: "refused"`) и проверяйте бизнес-правила в коде.

---

## Калькулятор ёмкости GPU, конфиг vLLM и Structured Output

### 1. Калькулятор KV-кэша (GQA и MLA) и ёмкости GPU

```python
from dataclasses import dataclass

@dataclass(frozen=True)
class ModelKVSpec:
    name: str
    n_layers: int
    n_kv_heads: int = 0
    d_head: int = 0
    mla_latent_dim: int | None = None  # DeepSeek-V2/V3/R1: d_c (напр. 512)
    mla_rope_dim: int = 0              # DeepSeek-V2/V3/R1: decoupled RoPE d_R (напр. 64)

def kv_bytes_per_token(spec: ModelKVSpec, dtype_bytes: float = 2.0) -> float:
    if spec.mla_latent_dim is not None:
        # Сжатый латент c_t^{KV} + decoupled RoPE k_t^R на слой (напр. 512 + 64 = 576)
        return spec.n_layers * (spec.mla_latent_dim + spec.mla_rope_dim) * dtype_bytes
    return 2 * spec.n_layers * spec.n_kv_heads * spec.d_head * dtype_bytes

def max_concurrent_seqs(
    spec: ModelKVSpec,
    gpu_mem_gib: float,
    num_gpus: int,
    weight_bytes_gib: float,
    avg_seq_len: int,
    dtype_bytes: float = 2.0,
    gpu_util: float = 0.90,
    block_size: int = 16,
) -> int:
    usable_bytes = gpu_mem_gib * num_gpus * gpu_util * (1024**3)
    kv_budget = usable_bytes - weight_bytes_gib * (1024**3)
    if kv_budget <= 0:
        return 0
    # Округляем длину вверх до кратности размеру блока PagedAttention
    aligned_len = ((avg_seq_len + block_size - 1) // block_size) * block_size
    bytes_per_seq = aligned_len * kv_bytes_per_token(spec, dtype_bytes)
    return int(kv_budget // bytes_per_seq)

llama3_70b = ModelKVSpec("Llama-3-70B-GQA8", n_layers=80, n_kv_heads=8, d_head=128)
deepseek_v3 = ModelKVSpec("DeepSeek-V3-MLA", n_layers=61, mla_latent_dim=512, mla_rope_dim=64)

print("Llama-3-70B FP8w + BF16 KV (2x80 GiB, 8K):",
      max_concurrent_seqs(llama3_70b, 80, 2, weight_bytes_gib=70, avg_seq_len=8192, dtype_bytes=2.0))
print("Llama-3-70B FP8w + FP8  KV (2x80 GiB, 8K):",
      max_concurrent_seqs(llama3_70b, 80, 2, weight_bytes_gib=70, avg_seq_len=8192, dtype_bytes=1.0))
print(f"DeepSeek-V3 MLA BF16 B/tok: {kv_bytes_per_token(deepseek_v3, 2.0):.0f} "
      f"(128K = {131072 * kv_bytes_per_token(deepseek_v3, 2.0) / 1024**3:.2f} GiB)")
```

*(При `TP=2` веса и KV шардируются между 2 GPU: из `144 GiB` полезной памяти после `70 GiB` весов FP8 остаётся `74 GiB` — это `29` одновременных 8K-запросов в BF16 KV и `59` в FP8 KV; для DeepSeek-V3 `61 × 576 × 2 = 70 272 B/tok`, `128K = 8.58 GiB`.)*

### 2. Конфигурация продакшн-сервера vLLM (agentic workload)

Потолок `max-num-seqs: 59` берётся прямо из вывода калькулятора выше для `2×H100`, `FP8` весов и `FP8` KV-кэша на среднем контексте `8K`:

```yaml
# config.yaml — запуск: vllm serve meta-llama/Llama-3.3-70B-Instruct --config config.yaml
# Проверка после старта: curl -s http://localhost:8000/metrics | grep -E "gpu_cache_usage_perc|num_preemptions_total"
tensor-parallel-size: 2
quantization: "fp8"
kv-cache-dtype: "fp8"               # -50% памяти KV-кэша, +2x concurrency
max-model-len: 32768
max-num-seqs: 59                    # Из max_concurrent_seqs() для avg_seq_len=8192
gpu-memory-utilization: 0.90        # 10% запас под CUDA-контекст и активации
enable-prefix-caching: true         # Обязательно для агентов с общим system prompt
enable-chunked-prefill: true        # Защита TPOT от длинных промптов (Sarathi-style)
max-num-batched-tokens: 4096        # Бюджет токенов на 1 шаг планировщика
guided-decoding-backend: "xgrammar" # Быстрый CFG-бэкенд для JSON/tool calls
# Опционально для предсказуемых задач (код, JSON):
# speculative-config: '{"method":"eagle3","num_speculative_tokens":5}'
```

### 3. Гарантированный Structured Output + стабильный префикс

```python
from pydantic import BaseModel, Field
from typing import Literal

class RefundDecision(BaseModel):
    status: Literal["approved", "manual_review", "refused"]
    amount_usd: float | None = Field(default=None, ge=0)
    reason_code: str

# Статичный system prompt + неизменяемая JSON-схема = высокий hit rate Prefix Caching
SYSTEM_PREFIX = (
    "You are a payment compliance engine. "
    "Evaluate the ticket strictly against policy v4.2."
)

response = client.beta.chat.completions.parse(
    model="served-70b-fp8",
    messages=[
        {"role": "system", "content": SYSTEM_PREFIX},
        # Динамический payload ВСЕГДА в хвосте, чтобы не сбрасывать KV-cache префикса
        {"role": "user", "content": f"ticket_id={tid}\npayload={ticket_json}"},
    ],
    temperature=0.0,
    response_format=RefundDecision,
    extra_body={"guided_backend": "xgrammar"},
)
decision: RefundDecision = response.choices[0].message.parsed
```

---

## Компромиссы оптимизаций и диагностика preemption

| Техника | Что выигрываем | Чем платим / Режим отказа |
| :--- | :--- | :--- |
| **GQA / MLA** | Сжатие KV-cache (`4–28.4×` vs 64h MHA; `~57×` vs 128h MHA) | Нужна поддержка при обучении; MLA требует weight absorption |
| **Disaggregated P/D** | Нулевые помехи prefill↔decode, высокий goodput | Нужен быстрый RDMA/NVLink; риск простоя при перекосе P:D |
| **FP8 / INT4** | `2–4×` меньше памяти | INT4 хуже на длинных рассуждениях и точной арифметике |
| **Speculative Decoding** | `1.5–3×` ниже TPOT без потерь точности | На большом батче ($B \gg 32$) становится compute-bound и замедляет throughput |
| **Constrained Decoding** | 100% валидный синтаксис JSON / tool call | Галлюцинации в обязательных полях без `null`/error-ветки |
| **CUDA Graphs** *(запись цепочки GPU-ядер в один запуск)* | Срезает CPU overhead на запуске мелких ядер | Долгий **cold start** контейнера; padding до фиксированных батчей |

> [!WARNING]
> **OOM от вытеснения KV-cache (`preemption`):** если сумма растущих ответов превысит пул блоков в vLLM, планировщик вытесняет запросы в CPU RAM или заново пересчитывает prefill — на графиках вырастают скачки задержки (`TTFT`/`E2E`) в 5–10×. Следите за `vllm:gpu_cache_usage_perc` и `num_preemptions_total` (целевой потолок < 85–90%).

**Выбор движка под задачу:** **vLLM** — рабочий вариант по умолчанию с самой широкой поддержкой моделей; **SGLang** часто быстрее на ветвящихся агентах благодаря RadixAttention; **TensorRT-LLM** выжимает максимум из конкретного NVIDIA GPU ценой долгой сборки; **llama.cpp** — C++ стек для CPU/Apple Silicon/edge.

---

## Шпаргалка деплоя: что проверять по симптому

| Симптом / решение | Метрика или формула | Действие |
| :--- | :--- | :--- |
| Плавность ответа проседает при длинном промпте | `p95 TPOT > 40 ms` | Включите `enable-chunked-prefill` или вынесите Prefill в отдельный пул (DistServe) |
| Скачки `TTFT` / `E2E` в `5–10×` под нагрузкой | `vllm:gpu_cache_usage_perc > 0.90`, растёт `num_preemptions_total` | Перейдите на `kv-cache-dtype: fp8`, увеличьте `TP` или ограничьте `max-num-seqs` |
| Просел hit rate кэша префикса | Доля `prefix_cache_hit` упала | Вынесите `timestamp`, `request_id` и изменяемые tools в хвост (`append-only`) |
| Нужен расчёт памяти до заказа GPU | `2 × n_layers × n_kv × d_head × S × b` (MLA: `n_layers × (512 + 64) × b`) | Закладывайте `10%` запаса (`gpu-memory-utilization: 0.90`) |
| Измерять ли `tok/s` как главный KPI? | `goodput` при `TTFT` и `TPOT` SLO | Измеряйте goodput, а не сырой `tok/s` в вакууме |
| Включать ли Speculative Decoding ($\gamma=4\text{–}8$)? | Размер батча `B` | Включайте при малом `B` (чат, код); выключайте в batch-heavy оффлайне |
| Гарантированный JSON врёт в числах | Обязательное поле без `null` / `status: "refused"` | Добавьте ветку отказа в схему `Pydantic` и проверяйте бизнес-правила в коде |

---

## Первоисточники и что почитать дальше

- Stanford CS336 (Spring 2026), Lecture 10: Inference — исходный конспект и расчёты H100 / Llama 2 13B.
- [The Scaling Book: Transformers & Inference (JAX/Google)](https://jax-ml.github.io/scaling-book/inference/) — фундаментальный разбор roofline и памяти.
- [vLLM / PagedAttention — Kwon et al., 2023 (arXiv:2309.06180)](https://arxiv.org/abs/2309.06180)
- [SGLang / RadixAttention — Zheng et al., 2023 (arXiv:2312.07104)](https://arxiv.org/abs/2312.07104)
- [DistServe: Disaggregated Prefill and Decoding — Zhong et al., 2024 (arXiv:2401.09670)](https://arxiv.org/abs/2401.09670)
- [Sarathi-Serve: Chunked Prefill — Agrawal et al., 2024 (arXiv:2403.02310)](https://arxiv.org/abs/2403.02310)
- [Grouped-Query Attention (GQA) — Ainslie et al., 2023 (arXiv:2305.13245)](https://arxiv.org/abs/2305.13245) · [DeepSeek-V2 (MLA) (arXiv:2405.04434)](https://arxiv.org/abs/2405.04434) · [DeepSeek-V4 (CSA/HCA/DSA) (arXiv:2606.19348)](https://arxiv.org/abs/2606.19348)
- [AWQ — Lin et al., 2023 (arXiv:2306.00978)](https://arxiv.org/abs/2306.00978) и [GPTQ — Frantar et al., 2022 (arXiv:2210.17323)](https://arxiv.org/abs/2210.17323)
- [Fast Inference via Speculative Decoding — Leviathan et al., 2023 (arXiv:2211.17192)](https://arxiv.org/abs/2211.17192), [Medusa (arXiv:2401.10774)](https://arxiv.org/abs/2401.10774), [EAGLE (arXiv:2401.15077)](https://arxiv.org/abs/2401.15077)
- [Outlines: Efficient Guided Generation — Willard & Louf, 2023 (arXiv:2307.09702)](https://arxiv.org/abs/2307.09702)
- [XGrammar: Flexible and Efficient Structured Generation — Dong et al., 2024 (arXiv:2411.15100)](https://arxiv.org/abs/2411.15100)
