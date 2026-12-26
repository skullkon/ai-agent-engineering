# Глава 05. Инференс, KV-cache и production serving

*Почему один токен стоит в десятки раз дороже другого, как HBM-пропускная способность диктует SLO, и как идеи из виртуальной памяти ОС превращают хрупкий прототип в продакшн-кластер на vLLM и SGLang.*

**Источники:** CS336 `lecture_10.py` (Inference, Arithmetic Intensity, KV-cache, GQA/MLA, Quantization, Speculative Decoding, Continuous Batching, PagedAttention), CS329Z `lecture02.pdf` (Constrained Decoding, Structured I/O, KV-cache invalidation).

---

## Зачем это бэкенд-инженеру

Претрейн — разовая капитальная затрата (CapEx). Инференс — бесконечный OpEx, который платится на каждом пользовательском запросе, на каждом шаге цикла агента, на каждом прогоне evals и даже внутри RL-цикла пост-тренинга. Как подчёркивается в Stanford CS336, DeepSeek v4 обучался на $32\text{T}$ токенов, а один только провайдер вроде OpenAI обрабатывает порядка $8.6\text{T}$ токенов *в день* — за четыре дня продакшн-трафика сжигается больше токенов, чем ушло на весь претрейн.

Если мыслить привычными категориями бэкенда, serving LLM гораздо ближе к **СУБД и планировщику ОС**, чем к stateless-микросервису на Go или Python:

- **Prefill** похож на тяжёлый аналитический `SEQ SCAN` с массовыми векторными операциями: он упирается в вычислительные ядра (CPU/Tensor Cores) и хорошо параллелится по входу.
- **Decode** похож на последовательный обход связного списка с кэш-миссами: на каждый новый токен приходится заново протаскивать десятки гигабайт весов и истории из HBM, выполняя крошечное число FLOP. Он **memory-bandwidth bound**.
- **KV-cache** — это materialized state каждой активной сессии, живущий в самой дорогой памяти (HBM GPU). Потерять префикс KV-кэша в агенте — то же самое, что сбросить buffer pool Postgres перед пиковым трафиком.
- **Batching и scheduler** — аналог connection pooler и планировщика потоков, где нужно одновременно держать жёсткие p95/p99 latency SLO и не сжигать деньги вхолостую на простое GPU.

Без понимания физики инференса невозможно ни адекватно посчитать unit economics (`$/1M` токенов), ни спроектировать системный промпт так, чтобы не инвалидировать кэш, ни отличить реальный bottleneck от неверной конфигурации vLLM/SGLang.

---

## SLO-метрики инференса: что на самом деле мерить

Для обычного REST API достаточно `p50/p95/p99 latency` и `RPS`. Для стримингового авторегрессионного API одной цифры мало — пользователь воспринимает задержку старта и скорость чтения раздельно, а батч-пайплайн вообще оптимизирует другую функцию.

| Метрика | Определение | Чем определяется | Кому критична |
| :--- | :--- | :--- | :--- |
| **TTFT** (Time To First Token) | Время от отправки запроса до прихода первого сгенерированного токена | Время **prefill** + ожидание в очереди scheduler + сеть | Чат, IDE-автокомплит, голосовой UI, интерактивные агенты |
| **TPOT / ITL** (Time Per Output Token / Inter-Token Latency) | Среднее (или per-step) время между двумя соседними токенами после первого | Скорость **decode** (HBM bandwidth, размер батча, длина KV-кэша) | Скорость стриминга (комфорт чтения человека ~50–100 мс/токен), многошаговые агенты |
| **E2E Latency** | $\text{TTFT} + (T_{\text{out}} - 1) \cdot \text{TPOT}$ | Обе фазы + остановки на tool calls | Синхронные API-вызовы без стриминга, SLA микросервисов |
| **Throughput** (`tok/s`) | Суммарное число выходных (или вход+выход) токенов в секунду на GPU/кластер | Размер батча $B$, эффективная утилизация HBM и Tensor Cores | Оффлайн-индексация, суммаризация логов, генерация rollouts для RL |
| **Goodput** (`SLO-passing req/s`) | Максимальный RPS, при котором доля запросов, уложившихся *одновременно* в целевой TTFT и TPOT SLO, не падает ниже порога (например, 99%) | Баланс prefill/decode interference, размер пула, политика admission control | Продакшн-планирование ёмкости (DistServe) |

> [!TIP]
> Не оптимизируйте сырой `throughput` в вакууме. Легко выжать рекордные `tok/s`, раздув батч до предела и похоронив `TTFT` и `TPOT` в секундах. Главная продакшн-метрика — **goodput** при заданном контракте вида `p95 TTFT < 500 ms` и `p95 TPOT < 40 ms`.

---

## Физика Prefill vs Decode и стена памяти (Arithmetic Intensity)

Чтобы понять, почему генерация одного токена в LLM катастрофически неэффективна для GPU, нужна одна формула — **арифметическая интенсивность** (arithmetic intensity): сколько операций с плавающей точкой (FLOP) мы выполняем на каждый байт, прочитанный или записанный в HBM.

Для флагманского ускорителя **NVIDIA H100 SXM5**:
- Пиковая производительность BF16/FP16 Tensor Cores: $989\text{ TFLOP/s}$.
- Пропускная способность HBM3: $3.35\text{ TB/s}$.
- **Точка перегиба (ridge point):**
$$I_{\text{H100}} = \frac{989 \times 10^{12}}{3.35 \times 10^{12}} \approx 295\text{ FLOP/byte}.$$

Любой кернел с интенсивностью ниже $295\text{ FLOP/byte}$ — **memory-bound**: Tensor Cores простаивают в ожидании данных из HBM. Выше $295$ — **compute-bound**: чип работает на полную мощность.

![Схема фаз Prefill и Decode и архитектура PagedAttention для управления KV-кэшем](../assets/images/02-inference-kv-cache.png)
*Иллюстрация 1. Две фазы инференса (compute-bound prefill vs memory-bound decode) и отображение логических блоков KV-кэша в физические страницы HBM (PagedAttention).*

### Расчёт из первых принципов (CS336 Lecture 10)

Обозначим: $B$ — размер батча, $S$ — число уже обработанных (предыдущих) токенов, $T$ — число новых токенов на текущем шаге, $D$ — скрытая размерность модели, $F$ — размерность MLP (обычно $\approx 3\text{–}4D$). Предполагаем точность BF16 ($2$ байта на число).

**1. Слои MLP (SwiGLU: $W_{\text{up}}, W_{\text{gate}} \in \mathbb{R}^{D\times F}$, $W_{\text{down}} \in \mathbb{R}^{F\times D}$):**
- Вычисления: три матричных умножения по $2BTDF$ FLOPs $= 6BTDF$.
- Память (чтение входов/выходов + чтение трёх матриц весов): $2 \cdot (2BTD + 2BTF + 3DF) = 4BTD + 4BTF + 6DF$ байт.
- Когда $BT \ll D, F$ (типичный режим декодирования), доминирует чтение весов $6DF$, и интенсивность упрощается до:
$$I_{\text{MLP}} = \frac{6BTDF}{4BTD + 4BTF + 6DF} \approx BT.$$

**2. Слои Attention (при использовании FlashAttention, без материализации матрицы $S\times T$ в HBM):**
- Вычисления ($QK^\top$ и $\text{softmax}(A)V$): $4BSTD$ FLOPs.
- Память (чтение $Q$ размера $BTD$, $K, V$ размера $BSD$, запись выхода $BTD$): $4BSD + 4BTD$ байт.
- Интенсивность:
$$I_{\text{attn}} = \frac{4BSTD}{4BSD + 4BTD} = \frac{ST}{S + T}.$$

Теперь подставим две фазы инференса:

| Фаза | Условие | $I_{\text{MLP}}$ | $I_{\text{attn}}$ | Режим на H100 ($I_{\text{ridge}} = 295$) |
| :--- | :--- | :--- | :--- | :--- |
| **Prefill** | $T = S$ (весь промпт разом) | $B \cdot S$ | $S / 2$ | **Compute-bound** (уже при $S = 1024, B = 1$ получаем $I_{\text{attn}} = 512 > 295$) |
| **Decode** | $T = 1$ (один токен за шаг) | $B$ (растёт с батчем!) | $\frac{S}{S+1} < 1$ | **Memory-bound** (attention вообще не лечится батчингом!) |

Обратите внимание на фундаментальную асимметрию: в **MLP** все последовательности батча делят *одни и те же* матрицы весов, поэтому при $B > 295$ MLP выходит в compute-bound. В **Attention** у каждой последовательности *свой собственный* KV-cache, поэтому рост $B$ не повышает арифметическую интенсивность внимания — оно навсегда застряло на $< 1\text{ FLOP/byte}$.

### Почему батчинг даёт trade-off latency vs throughput

В CS336 `lecture_10.py` приводится точный расчёт для **Llama 2 13B** ($S=1024, D=5120, F=13824, N=40, H=128, L=40, V=32000$) на одной H100 (80 GB, $3.35\text{ TB/s}$) в идеальном memory-bound режиме без оверхеда:

$$\text{latency} = \frac{\text{bytes}(\text{weights}) + B \cdot \text{bytes}(\text{KV}_{\text{seq}})}{\text{bandwidth}}, \qquad \text{throughput} = \frac{B}{\text{latency}}.$$

| Архитектура | Batch $B$ | Параметры (BF16) | KV-cache ($S=1024$) | Всего памяти | Latency (мс/токен) | Throughput (`tok/s`) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| MHA ($K = 40$) | 1 | 26.03 GB | 0.84 GB | 26.87 GB | 8.02 | 124.7 |
| MHA ($K = 40$) | 64 | 26.03 GB | 53.69 GB | 79.72 GB | 23.80 | 2 689.5 |
| MHA ($K = 40$) | 256 | 26.03 GB | 214.75 GB | **240.78 GB (OOM!)** | 71.87 | 3 561.8 |
| GQA-5 ($K = 8$) | 1 | 22.68 GB | 0.17 GB | 22.84 GB | 6.82 | 146.7 |
| GQA-5 ($K = 8$) | 64 | 22.68 GB | 10.74 GB | 33.41 GB | 9.97 | 6 416.7 |
| GQA-5 ($K = 8$) | 256 | 22.68 GB | 42.95 GB | 65.63 GB | 19.59 | **13 068.2** |

Переход от MHA к GQA с коэффициентом $5:1$ уменьшил не только KV-кэш в 5 раз, но и сами матрицы $W_K, W_V$ (минус $3.35\text{ GB}$ весов). В итоге на той же H100 при $B=256$ модель помещается в память и даёт **$4.86\times$ больше throughput**, чем MHA при $B=64$, и при этом **меньшую latency** ($19.59$ против $23.80$ мс/токен).

### Disaggregated Prefill / Decode (DistServe)

Если смешивать запросы в фазе prefill и decode на одной GPU, возникает **prefill-decode interference**: один прилетевший промпт на 16K токенов монополизирует Tensor Cores на сотни миллисекунд, и все остальные активные стримы ловят фриз по TPOT.

Архитектура **DistServe** ([arXiv:2401.09670](https://arxiv.org/abs/2401.09670)) разделяет кластер на два независимых пула:
- **Prefill Pool** — настроен под минимальный TTFT (небольшой батч, оптимальный Tensor Parallelism для быстрого счёта промпта).
- **Decode Pool** — настроен под максимальный goodput при соблюдении TPOT (большой батч, HBM-ориентированная топология).

Между ними по высокоскоростному интерконнекту (NVLink / RDMA InfiniBand) передаётся готовый KV-cache промпта. Такой же приём используют **Splitwise** и современные продакшн-роутеры (NVIDIA Dynamo, SGLang PD disaggregation, vLLM disagg).

```mermaid
flowchart LR
    C["Клиенты (API / Агенты)"] --> R["SLO Router (admission & prefix hash)"]
    R --> P["Prefill Pool (Compute-bound GPU, low TTFT)"]
    P -->|"Передача KV-cache (NVLink / RDMA)"| D["Decode Pool (Memory-bound GPU, high batch)"]
    D -->|"Token stream (SSE)"| C
    R -.->|"Cache hit по префиксу"| D
```

---

## Точный расчёт памяти KV-cache: MHA vs GQA vs MLA

Для стандартного трансформера с раздельным хранением $K$ и $V$ объём KV-кэша в байтах равен:

$$\text{KV}_{\text{bytes}} = 2 \cdot n_{\text{layers}} \cdot n_{\text{kv\_heads}} \cdot d_{\text{head}} \cdot L \cdot B \cdot b_{\text{elem}},$$

где $2$ — тензоры Key и Value, $L$ — длина последовательности (prompt + output), $B$ — число одновременных запросов, $b_{\text{elem}}$ — байт на элемент ($2$ для BF16/FP16, $1$ для FP8/INT8).

Посчитаем для **модели класса 70B** ($n_{\text{layers}} = 80$, $n_q = 64$, $d_{\text{head}} = 128$, как в Llama 3 70B):
- **MHA** ($n_{kv} = 64$): $2 \times 80 \times 64 \times 128 \times 2 = 2{,}621{,}440\text{ B/tok} = 2.50\text{ MiB/tok}$.
- **GQA-8** ($n_{kv} = 8$): $2 \times 80 \times 8 \times 128 \times 2 = 327{,}680\text{ B/tok} = 0.3125\text{ MiB/tok}$ (в $8\times$ меньше).
- **MLA (Multi-head Latent Attention)** из DeepSeek-V2/V3/R1 ([arXiv:2405.04434](https://arxiv.org/abs/2405.04434)): вместо отдельных $K$ и $V$ в кэш пишется **один сжатый латентный вектор** $c_t^{KV} = W^{DKV} h_t$ размерности $d_c = 512$ плюс отдельный неприсоединяемый к сжатию кусок $k_t^R$ для RoPE размерности $d_R = 64$. Итого всего $512 + 64 = 576$ чисел *на слой* (без множителя $2$!). При нормализации к тем же $80$ слоям в BF16: $80 \times 576 \times 2 = 92{,}160\text{ B/tok} = 90\text{ KiB/tok}$ (в **$28.4\times$ меньше**, чем MHA, и в **$3.56\times$ меньше**, чем GQA-8!). Для реального DeepSeek-V3/R1 ($61$ слой) это $70{,}272\text{ B/tok} \approx 68.6\text{ KiB/tok}$.

| Конфигурация | Байт / токен | MiB / токен | $L = 8\text{K}, B = 1$ | $L = 128\text{K}, B = 1$ | $L = 8\text{K}, B = 32$ |
| :--- | :---: | :---: | :---: | :---: | :---: |
| MHA ($n_{kv}=64$, BF16) | 2 621 440 | 2.500 | 20.00 GiB | 320.00 GiB | 640.00 GiB |
| GQA-8 ($n_{kv}=8$, BF16) | 327 680 | 0.313 | 2.50 GiB | 40.00 GiB | **80.00 GiB** |
| GQA-8 ($n_{kv}=8$, FP8 KV) | 163 840 | 0.156 | 1.25 GiB | 20.00 GiB | 40.00 GiB |
| MLA-norm ($80\text{L}, 576$, BF16) | 92 160 | 0.088 | 0.70 GiB | 11.25 GiB | 22.50 GiB |
| MLA DeepSeek-V3 ($61\text{L}, 576$, BF16) | 70 272 | 0.067 | 0.54 GiB | 8.58 GiB | 17.16 GiB |

Вспомните про веса: сама 70B-модель в BF16 занимает $\approx 140\text{ GB}$ (минимум 2×H100 80GB). На паре H100 (160 GB суммарно) под KV-кэш остаётся меньше 20 GB — то есть для GQA-8 в BF16 даже один 128K-запрос не влезет! Вот почему в проде для длинного контекста обязательны Tensor Parallelism (4–8×GPU), FP8 KV-кэш и архитектурные трюки:
- **CLA (Cross-Layer Attention)** — шарит KV между соседними слоями (как GQA шарит между головами).
- **Sliding Window / Local Attention** — ограничивает KV фиксированным окном, чередуя локальные и глобальные слои (Mistral 7B, Gemma 3, гибриды).
- **Линейное внимание / SSM (Mamba-2, GatedDeltaNet)** и разреженные схемы вроде **DeepSeek v4 (CSA/DSA/HCA)** — радикально снижают память на контексте 1M+.

---

## Управление динамическим трафиком: Continuous Batching, PagedAttention и RadixAttention

В отличие от обучения, где на входе плотный прямоугольный тензор $[B, S]$, живой трафик хаотичен: запросы прилетают в разное время, имеют разную длину ответа и часто делят длинный общий префикс (system prompt + определения tools + RAG-контекст).

### Continuous Batching (Orca) и Chunked Prefill (Sarathi-Serve)

При **static batching** сервер собирает группу запросов и ждёт, пока *самый длинный* запрос в батче сгенерирует `EOS`. Короткие запросы простаивают с padding-токенами, сжигая HBM и слоты.

**Continuous batching (iteration-level scheduling)** из системы Orca пересобирает батч на *каждом* шаге декодирования: завершившийся запрос тут же освобождает слот, а новый запрос из очереди заходит в батч без ожидания. Чтобы обрабатывать последовательности разной длины, используется **selective batching**: для attention каждая последовательность считается отдельно по своим KV-блокам, а для линейных/MLP-слоёв все текущие токены склеиваются в один плотный двумерный тензор $[\sum T_i, D]$.

**Chunked prefill** (Sarathi-Serve, [arXiv:2403.02310](https://arxiv.org/abs/2403.02310)) решает проблему префилл-помех без физического разделения GPU: длинный промпт (например, 8192 токена) режется на чанки (например, по 512 токенов) и подмешивается в обычный decode-батч. Каждый шаг получает предсказуемый токен-бюджет: и префилл едет compute-bound, и стримы не замирают.

### PagedAttention (vLLM): виртуальная память для GPU

Наивный аллокатор выделял под каждый запрос непрерывный кусок HBM размером `max_model_len`. Результат: **внутренняя фрагментация** (зарезервировано 4096 токенов, сгенерировано 120) и **внешняя фрагментация** (дыры между буферами). В статье vLLM ([arXiv:2309.06180](https://arxiv.org/abs/2309.06180)) показано, что в таких системах до 60–80% памяти KV-кэша уходит впустую.

**PagedAttention** переносит классический paging из ОС в CUDA-кернел:
- Логический KV-кэш последовательности режется на фиксированные блоки (обычно $16$ или $32$ токена на блок).
- Таблица страниц (**Block Table**) отображает логические номера блоков на произвольные несмежные физические фреймы в заранее выделенном пуле HBM.
- Внешняя фрагментация падает до **нуля**, внутренняя ограничена хвостовым блоком (< 16 токенов).
- **Copy-on-Write (CoW)**: при генерации $N$ вариантов (`n=4` для Best-of-N или beam search) физические блоки промпта делятся через refcount и копируются только при записи нового токена в разделяемый хвост.

### Prefix Caching и RadixAttention (SGLang)

В агентных пайплайнах 80–95% входных токенов часто повторяются: системный промпт, JSON-схемы 20 инструментов, история диалога из предыдущего хода. **Automatic Prefix Caching (vLLM)** хеширует полные блоки токенов и переиспользует их между запросами. **RadixAttention (SGLang)** ([arXiv:2312.07104](https://arxiv.org/abs/2312.07104)) идёт дальше и хранит активные и вытесняемые (LRU) KV-блоки в **сжатом префиксном дереве (Radix Tree)** прямо в GPU-памяти — оно автоматически находит самый длинный совпадающий префикс даже при ветвлении диалогов, few-shot промптах и многошаговых агентах.

```mermaid
flowchart TD
    Root["Radix Tree Root (пустой префикс)"] --> Sys["System Prompt + Tool Schemas (2048 tok, ref=3)"]
    Sys --> Turn1["Диалог A: Ход 1 (1500 tok, ref=2)"]
    Sys --> RagB["Запрос B: RAG-документ #42 (3000 tok, ref=1)"]
    Turn1 --> Turn2a["Диалог A: Ветка 1 (tool call, LRU)"]
    Turn1 --> Turn2b["Диалог A: Ветка 2 (retry, ref=1)"]
```

> [!WARNING]
> **Ловушка из CS329Z (`lecture02.pdf`): не инвалидируйте KV-cache!** Вставить `timestamp`, случайный `request_id` или динамически пересортированный список tools в начало системного промпта — значит сломать позиционные эмбеддинги (RoPE) для *всех* последующих токенов. Весь статичный контент (инструкции, схемы инструментов, неизменяемые правила) держите в строгом префиксе; всё динамическое — строго в хвосте (append-only).

---

## Speculative Decoding: почему проверка почти бесплатна

Мы уже доказали, что prefill/проверка $k$ токенов за один forward pass использует ту же загрузку весов из HBM, что и генерация $1$ токена, пока батч мал. **Speculative Decoding** (Chen et al., Leviathan et al.) превращает эту асимметрию в **$1.5\text{–}3\times$ ускорение без единого бита потери качества** (lossless!).

Схема работы:
1. Дешёвая **draft-модель** $p$ (например, 1B–8B, либо встроенные головы) авторегрессионно предлагает $\gamma$ черновых токенов $x_1, \dots, x_\gamma$ (например, $\gamma = 4\text{–}8$).
2. Целевая **target-модель** $q$ (например, 70B) прогоняет **все $\gamma$ токенов параллельно** за *один* forward pass, получая истинные распределения $q(x_i \mid x_{<i})$.
3. Модифицированный **rejection sampling**: каждый токен $x_i$ принимается с вероятностью $\min\!\left(1, \frac{q(x_i)}{p(x_i)}\right)$. На первом отклонённом токене остаток пересэмплируется из нормализованного распределения $\max(q - p, 0)$.

### Математическая гарантия точности (пример из CS336)

Для словаря $\{A, B\}$ пусть $p(A) > q(A)$ (draft переоценивает $A$) и $p(B) < q(B)$. Тогда остаточное распределение $r = \text{norm}(\max(q - p, 0)) = [0, 1]$. Считаем вероятность итогового выбора:
- $P(A) = p(A)\cdot\frac{q(A)}{p(A)} + p(B)\cdot 1 \cdot 0 = q(A)$,
- $P(B) = p(B)\cdot 1 + p(A)\cdot\left(1 - \frac{q(A)}{p(A)}\right)\cdot 1 = q(B)$.

Итоговое распределение **математически тождественно** целевой модели $q$. Даже на шаге, где все $\gamma$ черновиков приняты, мы бонусом получаем $(\gamma+1)$-й токен из target-модели.

В продакшне вместо отдельной draft-модели (лишние веса в HBM и сложный роутинг) всё чаще используют:
- **Medusa** ([arXiv:2401.10774](https://arxiv.org/abs/2401.10774)): несколько лёгких prediction heads поверх последнего слоя target-модели.
- **EAGLE / EAGLE-2/3** ([arXiv:2401.15077](https://arxiv.org/abs/2401.15077)): крошечная 1-слойная draft-голова, которая принимает скрытые состояния (features) верхнего слоя target-модели и достигает заметно более высокого acceptance rate (особенно на коде и JSON, где много предсказуемых токенов).
- **N-gram / Prompt Lookup**: бесплатное угадывание копируемых фрагментов прямо из промпта (идеально для редактирования кода и RAG).

---

## Квантизация: сжимаем веса и KV-cache

Поскольку декодирование ограничено пропускной способностью HBM, уменьшение размера весов и KV-кэша в 2–4 раза даёт почти линейный прирост скорости *на малых батчах* и радикально увеличивает доступный бюджет под KV-кэш.

Базовая аффинная квантизация:
$$x_q = \text{round}\!\left(\frac{x}{s}\right) + z, \qquad \hat{x} = (x_q - z)\cdot s,$$
где $s$ — scale, $z$ — zero point (вычисляются per-tensor, per-channel или per-group, например, на блок из 128 весов).

| Формат | Байт / эл. | Где применяется | Trade-off |
| :--- | :---: | :--- | :--- |
| **FP32** | 4.0 | Optimizer states, master weights при обучении | Избыточен для инференса |
| **BF16 / FP16** | 2.0 | Эталон инференса (default) | Лучшая точность, но жрёт $2\times$ HBM |
| **FP8 (E4M3)** | 1.0 | Нативные Tensor Cores H100/B200 (веса + активации + KV) | Почти нулевая потеря качества на 70B+, ~$1.6\text{–}2\times$ ускорение |
| **INT8 (W8A8)** | 1.0 | Старые GPU (A100/L4), KV-кэш | Чуть хуже FP8 на outliers в активациях (SmoothQuant) |
| **INT4 / FP4 (W4A16)** | 0.5 | Память-ограниченный serving и локальный запуск | $4\times$ меньше памяти, заметно выше деградация на сложных задачах без калибровки |

Ключевые методы **PTQ (Post-Training Quantization)** — не требуют дорогого переобучения:
- **GPTQ** ([arXiv:2210.17323](https://arxiv.org/abs/2210.17323)): использует приближение гессиана (вторые производные по калибровочному датасету), чтобы корректировать оставшиеся неквантизованные веса и компенсировать ошибку.
- **AWQ (Activation-Aware Weight Quantization)** ([arXiv:2306.00978](https://arxiv.org/abs/2306.00978)): наблюдение — лишь **0.1–1% весовых каналов**, которые попадают на крупные активации, критически влияют на выход. Защищая их масштабированием (per-channel scaling), AWQ добивается сильного сжатия (например, $4\times$ по памяти и ~$3.2\times$ ускорение для low-bit) без заметного обвала perplexity.

---

## Стратегии декодирования и Structured Outputs (Constrained Decoding)

Надёжный бэкенд не имеет права надеяться, что модель «скорее всего закроет фигурную скобку» в tool call. Для гарантированного соблюдения контракта (JSON Schema, regex, SQL, EBNF) нужно понимать и сэмплирование, и маскирование логитов.

### Управление сэмплированием
На последнем шаге модель выдаёт вектор логитов $z \in \mathbb{R}^{|V|}$ (для словаря $|V| \sim 10^5$). Распределение вероятностей:
$$P(y_t = i \mid y_{<t}) = \frac{\exp(z_i / \tau)}{\sum_j \exp(z_j / \tau)},$$
- **Temperature $\tau$**: при $\tau \to 0$ получаем `greedy decoding` (детерминированно, оптимум для строгого извлечения фактов и JSON-полей); $\tau \in [0.6, 1.0]$ повышает разнообразие (код, reasoning rollouts, Best-of-N).
- **Top-$k$**: оставляет только $k$ самых вероятных токенов. Проблема — не адаптируется к энтропии (на узком пике пускает мусор, на плоском отрезает разумные варианты).
- **Top-$p$ (nucleus sampling)**: оставляет минимальный префикс отсортированных токенов с суммарной вероятностью $\ge p$. Применяйте либо `top_p`, либо строгий `temperature`, а для tool calling часто ставят $\tau = 0$.

### Constrained Decoding: FSM и CFG-маскирование логитов

**Идея:** перед операцией `softmax` мы накладываем булеву маску $M_t \in \{0, -\infty\}^{|V|}$, которая обнуляет вероятность всех токенов, нарушающих заданную грамматику на текущем шаге. Модель физически *не может* сгенерировать невалидный JSON или неизвестное имя поля.

Два поколения движков:
1. **FSM (Finite-State Machine)** — **Outlines** ([arXiv:2307.09702](https://arxiv.org/abs/2307.09702)) и FSM в **SGLang**: компилирует regex / простую JSON-схему в конечный автомат и заранее индексирует словарь токенов по состояниям. Во время декодирования lookup маски занимает микросекунды. Но рекурсивные схемы (вложенные JSON, полноценный код) регулярным языком не выражаются.
2. **CFG / Pushdown Automaton** — **XGrammar** ([arXiv:2411.15100](https://arxiv.org/abs/2411.15100)): работает с полноценными контекстно-свободными грамматиками (CFG). Главный трюк — **разделение словаря**: большинство токенов являются *context-independent* (их валидность зависит только от верхушки стека, маски кэшируются заранее), и только малая доля *context-dependent* токенов проверяется на лету. Построение маски на CPU **перекрывается (overlap)** с GPU-вычислением текущего шага — накладные расходы падают почти до нуля.

> [!IMPORTANT]
> **Осторожно с «тихими» багами constrained decoding:** грамматика гарантирует *синтаксис*, но не *семантику*. Если модель хочет написать отказ, а схема требует `{"amount": number}`, она сгенерирует галлюцинированное число `0` или `999`. Всегда оставляйте в схеме явный escape hatch (например, `error` / `null` / `status: "refused"`) и валидируйте бизнес-правила на бэкенде.

---

## Практический разбор: архитектура и код

### 1. Калькулятор KV-кэша и ёмкости GPU (перед заказом нод)

```python
from dataclasses import dataclass

@dataclass(frozen=True)
class ModelKVSpec:
    name: str
    n_layers: int
    n_kv_heads: int
    d_head: int
    mla_latent_dim: int | None = None  # Если задано (DeepSeek-V2/V3/R1), игнорируем K/V split

def kv_bytes_per_token(spec: ModelKVSpec, dtype_bytes: float = 2.0) -> float:
    if spec.mla_latent_dim is not None:
        # Один сжатый вектор c_t^{KV} + decoupled RoPE k_t^R на слой
        return spec.n_layers * spec.mla_latent_dim * dtype_bytes
    return 2 * spec.n_layers * spec.n_kv_heads * spec.d_head * dtype_bytes

def max_concurrent_seqs(
    spec: ModelKVSpec,
    gpu_mem_gb: float,
    num_gpus: int,
    weight_bytes_gb: float,
    avg_seq_len: int,
    dtype_bytes: float = 2.0,
    gpu_util: float = 0.90,
    block_size: int = 16,
) -> int:
    usable_bytes = gpu_mem_gb * num_gpus * gpu_util * (1024**3)
    kv_budget = usable_bytes - weight_bytes_gb * (1024**3)
    if kv_budget <= 0:
        return 0
    # Округляем длину вверх до кратности размеру блока PagedAttention
    aligned_len = ((avg_seq_len + block_size - 1) // block_size) * block_size
    bytes_per_seq = aligned_len * kv_bytes_per_token(spec, dtype_bytes)
    return int(kv_budget // bytes_per_seq)

llama3_70b = ModelKVSpec("Llama-3-70B-GQA8", n_layers=80, n_kv_heads=8, d_head=128)
print("FP8 weights + BF16 KV on 2xH100 (8K ctx):",
      max_concurrent_seqs(llama3_70b, 80, 2, weight_bytes_gb=70, avg_seq_len=8192, dtype_bytes=2.0))
print("FP8 weights + FP8 KV on 2xH100 (8K ctx):",
      max_concurrent_seqs(llama3_70b, 80, 2, weight_bytes_gb=70, avg_seq_len=8192, dtype_bytes=1.0))
```

*(Замечание: при TP=2 веса и KV-кэш шардируются между 2 GPU, поэтому на `2xH100` при 70 GB весов FP8 под KV-кэш остаётся ~74 GiB → около 29 одновременных 8K-запросов в BF16 KV и ~59 в FP8 KV.)*

### 2. Конфигурация продакшн-сервера vLLM (agentic workload)

```yaml
# Пример параметров запуска vLLM для модели 70B FP8 на 2xH100 (TP=2)
model: "meta-llama/Llama-3.3-70B-Instruct"
tensor-parallel-size: 2
quantization: "fp8"
kv-cache-dtype: "fp8"               # -50% памяти KV-кэша, +2x concurrency
max-model-len: 32768
gpu-memory-utilization: 0.90        # 10% запас под CUDA-контекст и активации
enable-prefix-caching: true         # Обязательно для агентов с общим system prompt
enable-chunked-prefill: true        # Защита TPOT от длинных промптов (Sarathi-style)
max-num-batched-tokens: 4096        # Верхний бюджет токенов на 1 шаг планировщика
guided-decoding-backend: "xgrammar" # Быстрый CFG-бэкенд для JSON/tool calls
# Опционально для предсказуемых задач (код, JSON):
# speculative-config: '{"method":"eagle3","num_speculative_tokens":5}'
```

### 3. Гарантированный Structured Output + стабильный префикс (OpenAI-compatible client)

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

## Подводные камни, trade-offs и режимы отказа

| Техника | Что выигрываем | Чем платим / Режим отказа |
| :--- | :--- | :--- |
| **GQA / MLA** | Резкое сжатие KV-cache ($4\text{–}28\times$) и рост батча | Нужна поддержка при обучении; MLA требует поглощения матриц (weight absorption) для быстрого декодирования |
| **Disaggregated P/D** | Нулевые помехи prefill↔decode, высокий goodput | Нужен быстрый RDMA/NVLink; при перекосе соотношения P:D один из пулов простаивает |
| **FP8 / INT4 KV & weights** | $2\text{–}4\times$ меньше памяти, выше bandwidth efficiency | INT4 заметно просаживает качество на длинных рассуждениях и точной арифметике (needle-in-haystack) |
| **Speculative Decoding** | $1.5\text{–}3\times$ снижение TPOT без потери точности | На высоком батче ($B \gg 32$) превращается в compute-bound и может **замедлить** throughput |
| **Constrained Decoding** | 100% синтаксически валидный JSON / tool call | Жёсткая схема навязывает галлюцинации при неоднозначном входе; «неправильная» токенизация пробелов |
| **CUDA Graphs** | Убирает CPU overhead на запуск сотен мелких кернелов | Долгий cold start контейнера; требует padding до дискретных размеров батча |

> [!WARNING]
> **OOM от KV-cache eviction (preemption):** в vLLM, если суммарный объём растущих ответов превышает пул физических блоков, планировщик вынужден **вытеснять (preempt/swap)** наименее приоритетные запросы в CPU RAM или полностью пересчитывать их prefill. На графиках это выглядит как внезапный «пилообразный» спайк TTFT/E2E в 5–10×. Мониторьте метрику `vllm:gpu_cache_usage_perc` и `num_preemptions_total` — рабочая зона должна держаться ниже 85–90%.

> [!NOTE]
> **Выбор движка serving:** **vLLM** — универсальный default с огромной экосистемой и хорошей поддержкой моделей. **SGLang** — часто выигрывает на агентных и ветвящихся сценариях благодаря RadixAttention и оптимизированным scheduler-пайплайнам. **TensorRT-LLM** — максимум выжатого железа под конкретный NVIDIA GPU, но самый высокий порог входа и долгое время сборки engine. **llama.cpp** — C++ стек для CPU/Apple Silicon/edge.

---

## Ключевые выводы (Cheat Sheet)

- **Prefill compute-bound, Decode memory-bound.** На H100 точка перегиба $\approx 295\text{ FLOP/byte}$. Интенсивность decode-attention равна $\frac{S}{S+1} < 1$ и не улучшается ростом батча.
- **Считайте KV-cache до деплоя:** $2 \cdot n_L \cdot n_{kv} \cdot d_h \cdot L \cdot B \cdot b$. Для 70B-класса (BF16, 128K, $B=1$): MHA = **320 GiB**, GQA-8 = **40 GiB**, MLA (80L, 576) = **11.25 GiB**.
- **Мерите goodput, а не сырой `tok/s`:** фиксируйте целевые `TTFT` и `TPOT` SLO, а при сильной интерференции включайте chunked prefill или PD disaggregation.
- **Paging + Prefix Caching = обязательный минимум для агентов.** PagedAttention убирает фрагментацию, а RadixAttention/APC экономит до 90% prefill — при условии, что динамические поля (timestamps, user data) стоят в конце промпта.
- **Speculative decoding бесплатен математически, но не по FLOPs:** идеально снижает latency при малых батчах и предсказуемых форматах (код, JSON), но выключайте его в batch-heavy оффлайне.
- **FP8 — новый default для H100/B200:** даёт почти бесплатное $2\times$ по памяти для весов и KV-кэша; INT4/AWQ держите для memory-limited сценариев после обязательного eval-прогона.
- **Constrained decoding (Outlines/XGrammar) закрывает синтаксис, но не логику:** всегда проектируйте схемы с `null`/error-веткой и валидацией инвариантов в коде.

---

## Первоисточники и что почитать дальше

- Stanford CS336 (Spring 2026), Lecture 10: Inference — исходный конспект и расчёты H100 / Llama 2 13B.
- [The Scaling Book: Transformers & Inference (JAX/Google)](https://jax-ml.github.io/scaling-book/inference/) — фундаментальный разбор roofline и памяти.
- [vLLM / PagedAttention — Kwon et al., 2023 (arXiv:2309.06180)](https://arxiv.org/abs/2309.06180)
- [SGLang / RadixAttention — Zheng et al., 2023 (arXiv:2312.07104)](https://arxiv.org/abs/2312.07104)
- [DistServe: Disaggregated Prefill and Decoding — Zhong et al., 2024 (arXiv:2401.09670)](https://arxiv.org/abs/2401.09670)
- [Sarathi-Serve: Chunked Prefill — Agrawal et al., 2024 (arXiv:2403.02310)](https://arxiv.org/abs/2403.02310)
- [Grouped-Query Attention (GQA) — Ainslie et al., 2023 (arXiv:2305.13245)](https://arxiv.org/abs/2305.13245) и [DeepSeek-V2 (MLA) (arXiv:2405.04434)](https://arxiv.org/abs/2405.04434)
- [AWQ — Lin et al., 2023 (arXiv:2306.00978)](https://arxiv.org/abs/2306.00978) и [GPTQ — Frantar et al., 2022 (arXiv:2210.17323)](https://arxiv.org/abs/2210.17323)
- [Fast Inference via Speculative Decoding — Leviathan et al., 2023 (arXiv:2211.17192)](https://arxiv.org/abs/2211.17192), [Medusa (arXiv:2401.10774)](https://arxiv.org/abs/2401.10774), [EAGLE (arXiv:2401.15077)](https://arxiv.org/abs/2401.15077)
- [Outlines: Efficient Guided Generation — Willard & Louf, 2023 (arXiv:2307.09702)](https://arxiv.org/abs/2307.09702)
- [XGrammar: Flexible and Efficient Structured Generation — Dong et al., 2024 (arXiv:2411.15100)](https://arxiv.org/abs/2411.15100)
