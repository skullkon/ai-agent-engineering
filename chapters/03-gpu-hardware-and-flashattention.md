# Глава 03. Железо GPU и FlashAttention

**Практическая физика вычислений: почему нейросети упираются в пропускную способность памяти, а не в FLOP/s, и как tiling + online softmax устраняют узкое место $O(N^2)$**

**Источники:** CS336 (Lecture 2, Lecture 5, Lecture 6, Assignment 2: Systems), FlashAttention-1/2 (Dao et al.), Online Softmax (Milakov & Gimelshein, 2018), JAX Scaling Book (Roofline)

---

## Зачем это бэкенд-инженеру

Представьте классический инцидент в проде: CPU сервиса загружен на 8 %, но p99 latency улетел за 2 секунды, потому что каждый HTTP-запрос делает десятки мелких round-trip в PostgreSQL без батчинга и индексов. С точки зрения backend-архитектуры **GPU в LLM-пайплайнах страдает от точно такой же болезни**: пиковые терафлопсы простаивают, пока чип ждёт данные из глобальной памяти (`HBM`).

Понимание анатомии GPU и алгоритма FlashAttention даёт бэкенд-инженеру три прикладных преимущества:

- **Реальная диагностика узких мест:** вы перестаёте оценивать стоимость LLM-инференса и обучения только по «размеру модели в миллиардах параметров» и начинаете отличать `compute-bound` (`prefill`, большие `matmul`) от `memory-bound` (`decode`, `softmax`, `LayerNorm`, `ReLU`).
- **Грамотный выбор железа и SLO:** становится очевидно, зачем в кластере платят за пропускную способность `HBM` (3.35 TB/s на H100 и 8 TB/s на B200), а не только за сырые FLOP/s.
- **Проектирование длинного контекста:** вы понимаете, почему наивный `attention` ломает память и латентность квадратично от длины контекста $N$, а `FlashAttention` превращает его в потоковый оператор с линейным потреблением памяти по $N$.

| Бэкенд-аналогия | Эквивалент на GPU | Что оптимизируем |
| :--- | :--- | :--- |
| L1/L2 кэш CPU | Регистры и `SRAM` (`Shared Memory`) на `SM` | Уменьшаем число обращений к медленному слою |
| RAM / сетевой диск | `HBM` (High Bandwidth Memory) | Избегаем лишних round-trip и промежуточных материализаций |
| Склейка SQL-запросов / батчинг | `Operator fusion` (один Triton-kernel вместо 5) | Убираем промежуточные чтение/запись в `HBM` |
| Streaming cursor / chunked aggregation | `Tiling` + `online softmax` | Считаем точную статистику без загрузки всей таблицы в память |
| Индексный/выровненный скан (cache line) | `Memory coalescing` (транзакции по 128 байт) | Выжимаем реальную пропускную способность шины |

---

## Анатомия GPU: SMs, Tensor Cores и warps против CPU

**CPU** спроектирован для минимальной задержки одного потока (latency-oriented): огромные кэши L1/L2/L3, сложное предсказание ветвлений, внеочередное исполнение инструкций (out-of-order execution) и всего несколько десятков ядер.

**GPU** спроектирован для максимальной пропускной способности (throughput-oriented): вместо тяжёлого control logic площадь кристалла отдана тысячам простых АЛУ и специализированным матричным блокам (**Tensor Cores**).

### Иерархия исполнения: Grid → Block → Warp → Thread

В модели программирования CUDA / Triton вычисления организованы в четыре уровня:

1. **Thread (поток):** выполняет скалярную работу над элементом данных и владеет собственным набором быстрых регистров (до 255 регистров на поток).
2. **Warp (варп):** группа из **32 потоков**, исполняющих **одну и ту же инструкцию в lockstep** (SIMT) на одном `SM`.
3. **Thread block / CTA (блок потоков):** группа варпов, которая **гарантированно планируется на один `SM`** и может обмениваться данными через общую `SRAM` (`Shared Memory`).
4. **Grid (сетка):** вся коллекция блоков потоков, запущенная в рамках одного ядра (kernel).

Аналогия из мира бэкенда: **`SM` — это воркер-процесс с собственным локальным Redis в оперативке (`Shared Memory`)**, а **`warp` — корутина из 32 жёстко синхронизированных задач**. Когда один warp упирается в чтение из `HBM` (сотни тактов задержки), планировщик `SM` **бесплатно и мгновенно (за 0 тактов)** переключается на другой готовый warp. Именно массированный оверподписной мультиплексинг варпов скрывает латентность памяти.

### Четыре аппаратные ловушки, от которых зависит скорость ядра

1. **Control divergence (расхождение веток внутри warp):** если 16 потоков одного варпа пошли в ветку `if A`, а другие 16 — в `else B`, железо обязано выполнить **обе** ветки последовательно, маскируя неактивные потоки. Пропускная способность падает вдвое.
2. **Warp occupancy (заселённость `SM`):** регистровый файл на `SM` жёстко ограничен (65 536 32-битных регистров = 256 KB на A100/H100/B200). Посчитаем пример из CS336 Lecture 6:
   - Блок: 128 потоков, каждый использует 160 регистров $\Rightarrow 128 \times 160 = 20\,480$ регистров на блок.
   - На одном `SM` поместится $\lfloor 65\,536 / 20\,480 \rfloor = 3$ блока.
   - Это $3 \times 128 / 32 = 12$ активных варпов из 64 аппаратно доступных, то есть `occupancy` $= 12 / 64 = 18.75\%$.
   - Низкий `occupancy` не всегда плох (если каждый поток сам переиспользует много данных — `thread coarsening`), но при нехватке параллелизма `SM` нечем прикрывать задержки `HBM`.
3. **Bank conflicts в Shared Memory:** `SRAM` разбита на **32 банка по 4 байта**. За один такт каждый банк обслуживает только один уникальный адрес. При наивном умножении матриц, когда 32 потока читают первый столбец матрицы с шагом в 32 элемента, все 32 обращения бьют в один и тот же банк (**32-way bank conflict**) и сериализуются. Решение — `swizzling` (перемешивание индексов, например `row XOR col`).
4. **Memory coalescing и wave quantization:** обращения 32 потоков варпа к `HBM` склеиваются в **транзакции по 128 байт** (линии кэша). Идеальный случай — 32 потока подряд читают по 4 байта в одной линии. На уровне сетки возникает **wave quantization**: если на B200 (148 `SM`) запустить 160 блоков, первая волна загрузит все 148 `SM`, а вторая — всего 12, оставив 136 `SM` (92 % чипа) простаивать.

---

## Иерархия памяти и стена памяти (Memory Wall)

По данным Stanford CS336 (Lecture 5), за 20 лет пиковая вычислительная мощность ускорителей выросла в **~60 000 раз** (~3.0× каждые 2 года), пропускная способность DRAM/HBM — лишь в **~100 раз** (~1.6× каждые 2 года), а межчиповый интерконнект — в **~30 раз** (~1.4× каждые 2 года). Этот разрыв и называется **Memory Wall**.

Ниже — точные характеристики трёх поколений дата-центровых GPU NVIDIA из материалов CS336 (Lecture 2 и Lecture 6):

| Характеристика | A100 (80 GB) | H100 (80 GB) | B200 (192 GB) |
| :--- | :---: | :---: | :---: |
| Количество `SM` | 108 | 132 | 148 |
| Регистры (на 1 `SM`) | 256 KB | 256 KB | 256 KB |
| `L1 cache` + `Shared Memory` (на 1 `SM`) | 192 KB | 256 KB | 256 KB *(+ `TMEM`)* |
| `L2 cache` (общий на чип) | 40 MB | 50 MB | 96–126 MB |
| Объём `HBM` | 80 GB | 80 GB | 192 GB |
| Пропускная способность регистров | ~116 TB/s | ~401 TB/s | ~447 TB/s |
| Пропускная способность `L1` / `SMEM` | ~19 TB/s | ~33 TB/s | ~40 TB/s |
| Пропускная способность `L2` | ~5–8 TB/s | ~12 TB/s | ~17 TB/s |
| Пропускная способность `HBM` | 2.0 TB/s | 3.35 TB/s | 8.0 TB/s |
| Пик **FP32** (dense) | 19.5 TFLOP/s | 67.5 TFLOP/s | 75 TFLOP/s |
| Пик **BF16 / FP16** (dense Tensor Core) | 312 TFLOP/s | 989.5 TFLOP/s | 2 250 TFLOP/s |

> [!NOTE]
> У H100 и B200 в даташитах часто указывают «1979 TFLOP/s» и «4.5 PFLOP/s» — это цифры **со структурной разреженностью 2:4 (sparsity)**. Для стандартных плотных (dense) весов LLM реальный потолок ровно вдвое ниже: **989.5 TFLOP/s** на H100 и **2 250 TFLOP/s** на B200. На архитектуре Blackwell (B200) также появилась выделенная память `TMEM` для Tensor Cores между регистрами и `SMEM`.

```mermaid
flowchart TB
    subgraph GRID["Grid (весь kernel на GPU)"]
        HBM["HBM (глобальная память: 80-192 GB, 2-8 TB/s)"]
        L2["L2 cache (общий: 40-126 MB, 5-17 TB/s)"]
        subgraph SM["SM (один Streaming Multiprocessor, 108-148 шт.)"]
            subgraph CTA["Thread Block / CTA"]
                SMEM["L1 / Shared Memory (192-256 KB, 19-40 TB/s)"]
                subgraph WARP["Warp (32 потока в lockstep)"]
                    REG["Registers (256 KB на SM, 116-447 TB/s)"]
                    TC["Tensor Cores / ALU"]
                end
            end
        end
    end
    HBM <-->|"Coalesced 128B transactions"| L2
    L2 <--> SMEM
    SMEM <-->|"32 banks x 4B (swizzling)"| REG
    REG <--> TC
```

*Рис. 1. Отображение программной иерархии (`Grid -> CTA -> Warp -> Thread`) на физическую пирамиду памяти GPU. Разрыв скорости между `HBM` и `SRAM` составляет ~10×, а между `HBM` и регистрами — более ~50–120×.*

### Форматы чисел: почему BF16 вытеснил FP16

Память и пропускная способность `HBM` напрямую зависят от битности числа (`fp32` = 4 байта, `fp16`/`bf16` = 2 байта, `fp8` = 1 байт, `nvfp4` = 0.5 байта):

- **FP16** экономит память вдвое против FP32, но имеет узкий динамический диапазон: значение `1e-8` превращается в чистый `0` (underflow), что ломает градиенты и требует костылей с loss scaling.
- **BF16 (brain floating point)** занимает те же **2 байта**, но сохраняет **тот же диапазон экспоненты, что и FP32** (платя худшей точностью мантиссы, к которой глубокие сети устойчивы).
- **Mixed precision** в проде — стандарт: веса, активации и градиенты в `BF16`, а **состояния оптимизатора AdamW (`m`, `v`) и master-веса** хранятся в `FP32` ради численной стабильности накопления малых шагов.
- **FP8 (E4M3 / E5M2)** и **NVFP4** (с блочным scale-фактором на Blackwell; пример из CS336 L2 — Nemotron 3 Super) дополнительно удваивают и учетверяют темп вычислений, сдвигая нагрузку на Tensor Cores.

---

## Арифметическая интенсивность и модель Roofline

Ключевой инструмент системного анализа — **арифметическая интенсивность (Arithmetic Intensity, AI)**: отношение числа выполненных операций к числу перенесённых байт между `HBM` и чипом:

$$\text{AI} = \frac{\text{FLOPs}}{\text{Bytes transferred (HBM)}}$$

Каждое железо имеет точку перелома (**ridge point / accelerator intensity**):

$$\text{AI}_{\text{hw}} = \frac{\text{Peak FLOP/s}}{\text{HBM Bandwidth (B/s)}}$$

Для **NVIDIA H100** в **BF16 (dense)**:

$$\text{AI}_{\text{H100, BF16}} = \frac{989.5 \times 10^{12}\text{ FLOP/s}}{3.35 \times 10^{12}\text{ B/s}} \approx \mathbf{295\text{ FLOP/byte}}$$

То есть, чтобы полностью загрузить Tensor Cores на H100, **на каждый считанный или записанный из `HBM` байт нужно сделать минимум 295 операций с плавающей точкой**!

- Если $\text{AI} < \text{AI}_{\text{hw}}$ — операция **`memory-bound`** (время = `bytes / HBM_BW`, вычислительные блоки простаивают).
- Если $\text{AI} > \text{AI}_{\text{hw}}$ — операция **`compute-bound`** (время = `FLOPs / peak_FLOPs`, всё упирается в арифметику).

Простая связь с **MFU (Model FLOPs Utilization)**:

$$\text{MFU} = \frac{\text{actual FLOP/s}}{\text{promised FLOP/s}} \le \min\!\left(1,\; \frac{\text{AI}}{\text{AI}_{\text{hw}}}\right)$$

### Back-of-the-envelope: разные режимы одного трансформера

Посчитаем `AI` в `BF16` (2 байта на элемент) для ключевых операций (по материалам CS336 Lecture 2):

| Операция | FLOPs | Байты (`HBM` R/W) | $\text{AI}$ (FLOP/byte) | Режим на H100 ($\text{AI}_{\text{hw}} \approx 295$) |
| :--- | :---: | :---: | :---: | :--- |
| `ReLU(x)`, вектор $n$ | $n$ | $2n + 2n = 4n$ | **$0.25$** | Жёстко `memory-bound` (MFU < 0.1 %) |
| `GELU(x)`, вектор $n$ | $\sim 20n$ | $4n$ | **$\sim 5$** | `memory-bound` (не быстрее `ReLU` в изоляции!) |
| Dot product `x @ w`, длина $n$ | $2n$ | $4n + 2$ | **$\sim 0.5$** | `memory-bound` |
| **GEMV** `x @ W` ($1 \times n$ на $n \times n$) | $2n^2$ | $2n^2 + 4n$ | **$\approx 1$** | **`memory-bound`** (типичный LLM `decode`!) |
| **GEMM** `X @ W` ($N \times N$ на $N \times N$) | $2N^3$ | $3 \times 2N^2 = 6N^2$ | **$\approx N / 3$** | `compute-bound` при $N \ge 1024$ ($\text{AI} \approx 341$) |

> [!IMPORTANT]
> Практический вывод, объясняющий половину системных решений в LLM-инфраструктуре:
> - **Обучение и `prefill`** — это большие матрично-матричные умножения (**GEMM**), поэтому они `compute-bound`. Именно здесь работает знаменитая оценка CS336: **один шаг обучения стоит $\approx 6ND$ FLOPs** (`2ND` на forward-проход и `4ND` на backward-проход: градиенты по входам и градиенты по весам).
> - **Авторегрессионный `decode` (batch = 1)** — это матрично-векторное умножение (**GEMV**). Его $\text{AI} \approx 1$, поэтому генерация токенов **на 99 % ограничена пропускной способностью `HBM`**, а не терафлопсами. Чтобы вывести `decode` из зоны `memory-bound`, в инференс-движках используют **continuous batching** (увеличивая размер батча $B$, мы превращаем GEMV обратно в GEMM с $\text{AI} \approx B$).

### Насколько точны оценки «на салфетке»

Посчитаем задачу из CS336 Lecture 2: **сколько дней обучается модель 70B на 15T токенов на кластере из 1 024 × H100 при MFU = 50 %?**

- Полный бюджет вычислений: $C = 6 \times 70\times 10^9 \times 15\times 10^{12} = 6.3 \times 10^{24}\text{ FLOPs}$.
- Производительность кластера за сутки: $1024 \times 989.5\times 10^{12} \times 0.5 \times 86\,400 \approx 4.38 \times 10^{22}\text{ FLOP/day}$.
- Время: $6.3\times 10^{24} / 4.38\times 10^{22} \approx \mathbf{144\text{ дня}}$ (чуть меньше 5 месяцев).

А сколько максимум параметров поместится на **8 × H100 (80 GB)** с AdamW без учёта активаций? При смешанной точности каждый параметр занимает $2\text{ (bf16 weights)} + 2\text{ (bf16 grads)} + 8\text{ (fp32 moments } m, v\text{)} = 12$ байт (или 16 байт с отдельной fp32-копией master-весов). Итого $(8 \times 80\text{ GB}) / 12\text{ B} \approx 53\text{B}$ параметров — строгий верхний предел до добавления активаций и KV-кэша.

---

## Слияние операторов (Operator Fusion) и интуиция Triton

Рассмотрим, почему наивный PyTorch-код «съедает» скорость даже на элементарных функциях.

В функции `naive_softmax` (из CS336 Lecture 6) для матрицы $M \times N$ PyTorch последовательно запускает 5 отдельных CUDA-ядер:
1. `x_max = x.max(dim=1)` — читает $MN$, пишет $M$.
2. `x = x - x_max[:, None]` — читает $MN + M$, пишет $MN$.
3. `num = torch.exp(x)` — читает $MN$, пишет $MN$.
4. `den = num.sum(dim=1)` — читает $MN$, пишет $M$.
5. `y = num / den[:, None]` — читает $MN$, пишет $MN$.

**Итого:** $5MN + M$ чтений и $3MN + 2M$ записей в `HBM` ($\approx 8MN$ обращений к глобальной памяти). Хотя математически достаточно **1 чтения ($MN$) и 1 записи ($MN$)** — потенциальное **ускорение в 4 раза** просто за счёт исключения лишнего трафика в `HBM`!

Точно так же в `naive_gelu`: каждое промежуточное действие (`x * x`, `x^3`, `* 0.044715`, `tanh`, `* 0.5`) гоняет весь тензор через `HBM`. Использование `torch.compile(naive_gelu)` или ручного ядра объединяет всю цепочку в **одно ядро (kernel fusion)**: данные читаются в регистры/`SRAM` один раз, обрабатываются в кристалле и один раз записываются обратно.

### CUDA vs Triton: уровень абстракции

- **CUDA:** вы пишете код для **одного потока (`thread`)** и вручную управляете `shared memory`, синхронизацией барьеров и раскладкой регистров. Максимальный контроль, максимальная боль.
- **Triton (OpenAI):** вы мыслите на уровне **блока потоков (`thread block`)** и векторных операций над тайлами (`tl.load`, `tl.dot`, `tl.max`, `tl.store`). Компилятор Triton сам генерирует оптимизированный `PTX` (ассемблер GPU), выбирает `thread coarsening` (например, один поток обрабатывает 8 элементов), coalescing и раскладку `shared memory`.

Та же идея **tiling** работает и для матричного умножения (`matmul + ReLU`): выходная матрица $C$ режется на тайлы `BLOCK_M x BLOCK_N`. Каждый блок загружает нужные полоски $A$ и $B$ из `HBM` в `SRAM`, крутит цикл по `K` шагами `BLOCK_K`, накапливает результат в `FP32`-аккумуляторе **прямо в регистрах**, применяет `tl.maximum(acc, 0.0)` без записи промежуточной матрицы в `HBM` и сбрасывает готовый тайл $C$ в память. Арифметическая интенсивность подскакивает с $O(1)$ до $O(\text{tile\_size})$.

---

## FlashAttention-1/2: тайлинг и online softmax

В стандартном (vanilla) `attention` для матриц $Q, K, V \in \mathbb{R}^{N \times d}$ вычисляется:

$$S = \frac{QK^\top}{\sqrt{d}} \in \mathbb{R}^{N \times N}, \qquad P = \text{softmax}(S) \in \mathbb{R}^{N \times N}, \qquad O = PV \in \mathbb{R}^{N \times d}$$

**Главная проблема — не FLOPs, а материализация матрицы $N \times N$ в `HBM`.** При длинном контексте ($N = 32\,768$ или $128\,000$) матрица оценок внимания $S$ и вероятностей $P$ (да ещё для каждого `batch` и каждой `head`!) мгновенно выедает десятки гигабайт `HBM`, а её многократные чтение и запись на каждом шаге (`matmul -> mask -> softmax -> dropout -> matmul`) превращают `attention` в тяжёлый `memory-bound` затор.

![Сравнение наивного attention с многократными round-trip матрицы N x N в HBM и FlashAttention с тайлингом в SRAM](../assets/images/01-gpu-memory-wall.png)

*Наивный `attention` (слева) вынужден постоянно писать и перечитывать матрицу $N \times N$ через узкую шину `HBM`. `FlashAttention` (справа) загружает $Q, K, V$ небольшими тайлами в сверхбыструю `SRAM`, выполняет `softmax` и умножение на лету и никогда не материализует полную матрицу $N \times N$ в `HBM`.*

### Три кита FlashAttention (Dao et al., 2022–2023)

1. **Tiling (тайлинг):** $Q$ делится на блоки размера $B_q \times d$, а $K, V$ — на блоки $B_k \times d$. Все промежуточные матрицы $S_i^{(j)} = Q_i (K^{(j)})^\top / \sqrt{d}$ размера $B_q \times B_k$ живут исключительно в `SRAM` / регистрах.
2. **Online Softmax (Milakov & Gimelshein, 2018):** обычный численно стабильный `softmax` требует заранее знать максимум и сумму экспонент по **всей** строке $S$. Как же считать его по тайлам, не видя всей строки? Поддерживаем два бегущих вектора на строку тайла $Q_i$: текущий максимум $m_i^{(j)}$ и бегущий знаменатель (нормировочную сумму) $l_i^{(j)}$. При приходе нового тайла $K^{(j)}, V^{(j)}$ **перемасштабируем** старый аккумулятор по принципу телескопирующей суммы:

$$m_i^{(j)} = \max\!\left(m_i^{(j-1)},\; \text{rowmax}\!\left(S_i^{(j)}\right)\right)$$

$$\tilde{P}_i^{(j)} = \exp\!\left(S_i^{(j)} - m_i^{(j)}\right)$$

$$l_i^{(j)} = \exp\!\left(m_i^{(j-1)} - m_i^{(j)}\right) \cdot l_i^{(j-1)} + \text{rowsum}\!\left(\tilde{P}_i^{(j)}\right)$$

$$O_i^{(j)} = \text{diag}\!\left(\exp\!\left(m_i^{(j-1)} - m_i^{(j)}\right)\right) O_i^{(j-1)} + \tilde{P}_i^{(j)} V^{(j)}$$

После прохода по всем $T_k$ тайлам ключей/значений выполняется **одна** финальная нормализация: $O_i = \text{diag}(l_i^{(T_k)})^{-1} O_i^{(T_k)}$.
3. **Recomputation (перевычисление в backward-проходе):** вместо сохранения гигантских матриц $S$ и $P$ размера $O(N^2)$ для обратного прохода, сохраняем только компактный вектор `logsumexp` длины $N$: $L_i = m_i^{(T_k)} + \log(l_i^{(T_k)})$. В backward-проходе каждый тайл $S_i^{(j)}$ и $P_i^{(j)} = \exp(S_i^{(j)} - L_i)$ пересчитывается заново прямо в `SRAM`. **Мы намеренно тратим чуть больше дешёвых FLOPs, чтобы на порядок сократить дорогой трафик `HBM`!**

```mermaid
flowchart LR
    subgraph HBM["HBM (медленная, большая)"]
        Q["Q tile i (Bq x d)"]
        K["K tile j (Bk x d)"]
        V["V tile j (Bk x d)"]
        O_OUT["Output O tile i + L_i"]
    end
    subgraph SRAM["SRAM + Registers (в пределах одного SM)"]
        S["S_ij = Q_i @ K_j^T / sqrt(d)"]
        MS["Online update: m_ij, l_ij, P_tilde"]
        ACC["Rescale O_i + P_tilde @ V_j"]
    end
    Q -->|"1 load per outer step"| S
    K -->|"loop j = 1..Tk"| S
    S --> MS
    MS --> ACC
    V -->|"loop j = 1..Tk"| ACC
    ACC -->|"Final O_i / l_i after loop"| O_OUT
```

*Рис. 2. Поток данных во forward-проходе FlashAttention-2 (Algorithm 1 из CS336 Assignment 2). В `HBM` возвращаются только итоговый тайл `O_i` и скалярный вектор `L_i` (на каждую строку тайла) — матрица $N \times N$ никогда не покидает чип.*

### Что показывает бенчмарк (CS336 Lecture 5, GPT-2)

| Метрика (Attention на GPT-2) | Standard Attention (PyTorch) | FlashAttention | Изменение |
| :--- | :---: | :---: | :---: |
| Вычисления (GFLOPs) | 66.6 | **75.2** | **+13 %** (из-за recomputation) |
| Трафик `HBM` R/W (GB) | 40.3 | **4.4** | **−9.2×** |
| Время работы (ms) | 41.7 | **7.3** | **5.7× быстрее** |

Парадоксально только на первый взгляд: **сделав больше FLOPs, ядро ускорилось в 5.7 раза**. Это идеальная иллюстрация закона Memory Wall.

### Что улучшил FlashAttention-2 (поверх FA-1)

В FlashAttention-1 внешний цикл шёл по $K, V$, а внутренний по $Q$, что требовало постоянной записи и чтения промежуточного аккумулятора $O$ и $l$ обратно в `HBM`. **FlashAttention-2** сделал три ключевых системных улучшения (Dao, 2023; CS336 Assignment 2):

- **Перестановка циклов:** внешний цикл и параллелизм по блокам идут по тайлам $Q$ (и длине последовательности `seq_len`, а не только по `batch * heads`), а внутренний — по тайлам $K, V$. Каждый блок держит свой кусок `O_i` в регистрах до конца цикла без лишнего трафика в `HBM`.
- **Минимум non-matmul FLOPs:** нормализация `O_i` на `l_i` вынесена наружу из внутреннего цикла — на GPU Tensor Cores (matmul) в ~16× быстрее обычных векторных АЛУ (non-matmul).
- **Улучшенное распределение работы между варпами (split-Q вместо split-K):** снижает накладные расходы на коммуникацию через `shared memory`. В результате FA-2 достигает **50–73 %** теоретического пика FLOP/s на A100.

---

## Практический разбор: архитектура и код

### 1. Правильный бенчмаркинг GPU (без самообмана)

Запуск CUDA-ядра **асинхронен**: Python-поток лишь кладёт задачу в очередь и сразу возвращается. Поэтому `time.time()` без `synchronize()` замерит только накладные расходы CPU. Шаблон из CS336 Lecture 6:

```python
import torch

def benchmark_cuda(fn, num_warmups: int = 5, num_trials: int = 20) -> float:
    # Warmup прогревает кэши, аллокатор и JIT-компиляцию Triton/CUDA
    for _ in range(num_warmups):
        fn()
    torch.cuda.synchronize()

    # CUDA Events измеряют чистое время на GPU без джиттера планировщика ОС
    start = torch.cuda.Event(enable_timing=True)
    end = torch.cuda.Event(enable_timing=True)
    times_ms = []
    for _ in range(num_trials):
        start.record()
        fn()
        end.record()
        torch.cuda.synchronize()
        times_ms.append(start.elapsed_time(end))
    return sum(times_ms) / len(times_ms)
```

### 2. Fused Softmax на Triton (1 чтение, 1 запись вместо 8)

Адаптировано из `lecture_06.py`: один блок (`program_id(0)`) целиком забирает строку в регистры/`SRAM`, выполняет max → exp → sum → деление **без возврата в `HBM`** и записывает готовый результат:

```python
import torch
import triton
import triton.language as tl

@triton.jit
def triton_softmax_kernel(
    x_ptr, y_ptr,
    x_row_stride, y_row_stride,
    num_cols,
    BLOCK_SIZE: tl.constexpr,  # степень двойки >= num_cols
):
    row_idx = tl.program_id(0)
    col_offsets = tl.arange(0, BLOCK_SIZE)
    mask = col_offsets < num_cols

    # 1. Одно coalesced-чтение всей строки из HBM (невалидный хвост маскируем -inf)
    x_ptrs = x_ptr + row_idx * x_row_stride + col_offsets
    x_row = tl.load(x_ptrs, mask=mask, other=float("-inf"))

    # 2. Все вычисления происходят в регистрах / SRAM (0 обращений к HBM!)
    x_row = x_row - tl.max(x_row, axis=0)
    numerator = tl.exp(x_row)
    denominator = tl.sum(numerator, axis=0)
    y_row = numerator / denominator

    # 3. Одна запись обратно в HBM
    y_ptrs = y_ptr + row_idx * y_row_stride + col_offsets
    tl.store(y_ptrs, y_row, mask=mask)
```

### 3. Скелет FlashAttention-2 Forward (Algorithm 1 на понятном Python)

Для закрепления интуиции — точный тайловый цикл из CS336 Assignment 2 (в реальном Triton-ядре внутренний цикл работает над тайлами в `SRAM` и использует `tl.dot` на Tensor Cores):

```python
import math
import torch

def tiled_flash_attn_forward(Q: torch.Tensor, K: torch.Tensor, V: torch.Tensor,
                             Bq: int = 64, Bk: int = 64):
    N, d = Q.shape
    scale = 1.0 / math.sqrt(d)
    O = torch.empty_like(Q)
    L = torch.empty(N, device=Q.device, dtype=torch.float32)

    # Внешний цикл по тайлам Q (в Triton каждый тайл = отдельный thread block)
    for i in range(0, N, Bq):
        Qi = Q[i:i + Bq]                                    # [Bq, d] -> грузим в SRAM 1 раз
        Oi = torch.zeros((Qi.shape[0], d), device=Q.device, dtype=torch.float32)
        li = torch.zeros(Qi.shape[0], device=Q.device, dtype=torch.float32)
        mi = torch.full((Qi.shape[0],), float("-inf"), device=Q.device, dtype=torch.float32)

        # Внутренний цикл по тайлам K, V (для causal attention обрывается при j > i)
        for j in range(0, N, Bk):
            Kj = K[j:j + Bk]                                # [Bk, d]
            Vj = V[j:j + Bk]                                # [Bk, d]
            Sij = (Qi @ Kj.T) * scale                       # [Bq, Bk], только в SRAM!

            m_new = torch.maximum(mi, Sij.max(dim=-1).values)
            P_tilde = torch.exp(Sij - m_new[:, None])       # [Bq, Bk]
            alpha = torch.exp(mi - m_new)                   # поправка на новый максимум

            li = alpha * li + P_tilde.sum(dim=-1)
            Oi = alpha[:, None] * Oi + (P_tilde @ Vj)       # перемасштабирование + вклад тайла
            mi = m_new

        # Единственная финальная нормализация вне внутреннего цикла
        O[i:i + Bq] = (Oi / li[:, None]).to(Q.dtype)
        L[i:i + Bq] = mi + torch.log(li)                    # сохраняем logsumexp для backward
    return O, L
```

---

## Подводные камни, trade-offs и режимы отказа

| Подход | Память под attention | Скорость на длинном $N$ | Когда применять |
| :--- | :---: | :---: | :--- |
| Vanilla PyTorch Attention | $O(N^2)$ (OOM при $N \ge 16\text{K}$) | Медленно (memory-bound) | Только отладка и юнит-тесты малых тензоров |
| `torch.compile` | Склеивает elementwise/softmax, но сам по себе не всегда даёт оптимальный tiling | Средне | Быстрый бесплатный профит на `MLP`/активациях |
| FlashAttention-2 (Triton / CUDA) | **$O(N)$** (только `Q, K, V, O, L`) | **5×+ быстрее** за счёт HBM | Дефолт для обучения и `prefill` в проде |

> [!WARNING]
> **Классический сбой в проде — non-contiguous тензоры и silent fallback.** Если после `.transpose()` забыть `.contiguous()` или передать нестандартную маску внимания (arbitrary dense mask), PyTorch `scaled_dot_product_attention` может тихо откатиться с `FlashAttention` на `math`-реализацию с памятью $O(N^2)$ и внезапным `CUDA OOM` на длинном запросе. Всегда логируйте выбранный backend или проверяйте через `torch.profiler`.

> [!TIP]
> **Оптимизируйте только то, что показал профайлер (`Nsight Systems` / `torch.profiler`).** Переписывание `ReLU` на супер-эффективный PTX бессмысленно, если 85 % времени уходит на uncoalesced копирование или малые GEMM с плохим `wave quantization`. Сначала замер, потом гипотеза, потом замер.

> [!IMPORTANT]
> **FlashAttention не делает `decode` магически свободным от памяти при большом KV-кэше.** Он устраняет $O(N^2)$ при `prefill` и обучении, но при авторегрессионной генерации одного токена на длинном контексте мы всё равно обязаны читать весь **KV-cache** из `HBM` на каждом шаге (именно для этого нужны `GQA/MQA`, `MLA` и `PagedAttention`, о которых пойдёт речь в главе об инференсе).

---

## Ключевые выводы (Cheat Sheet)

- **Главное узкое место LLM-железа — `HBM` bandwidth**, а не терафлопсы: за 20 лет FLOPs выросли в ~60 000×, а пропускная способность памяти лишь в ~100×.
- **Всегда считайте Arithmetic Intensity:** порог `compute-bound` для H100 BF16 — **~295 FLOP/byte**. `ReLU`/`GELU`/dot-product/GEMV (`decode`) живут в `memory-bound`, большие GEMM (`prefill`/training) — в `compute-bound`.
- **Формула бюджета обучения:** ~**$6ND$ FLOPs** (`2ND` forward + `4ND` backward). Реальный ориентир качества системной инженерии — **MFU ≥ 50 %**.
- **GPU скрывает латентность через параллелизм варпов:** избегайте `control divergence`, `bank conflicts` в `SMEM` (32 банка), невыровненного доступа к `HBM` (128B транзакции) и `wave quantization` на числе `SM`.
- **Operator fusion и Triton** позволяют держать промежуточные данные в регистрах/`SRAM`, сокращая трафик в `HBM` в 4× и более (пример: fused softmax).
- **FlashAttention-1/2** заменяет $O(N^2)$ материализацию в `HBM` на **тайлинг в `SRAM` + online softmax + recomputation** через `logsumexp`. Ценой +13 % лишних FLOPs трафик в `HBM` падает в **9.2×**, а время работы — в **5.7×**.

---

## Первоисточники и что почитать дальше

- [Stanford CS336: Language Modeling from Scratch (Lectures 2, 5, 6 & Assignment 2)](https://stanford-cs336.github.io/) — базовый курс по системной физике LLM.
- [Tri Dao et al. — FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness (2022)](https://arxiv.org/abs/2205.14135) — оригинальная статья про тайлинг, recomputation и IO-complexity.
- [Tri Dao — FlashAttention-2: Faster Attention with Better Parallelism and Work Partitioning (2023)](https://arxiv.org/abs/2307.08691) — улучшение распараллеливания и перестановка циклов Q/K/V.
- [Maxim Milakov, Natalia Gimelshein — Online normalizer calculation for softmax (2018)](https://arxiv.org/abs/1805.02867) — математика инкрементального `softmax` за один проход.
- [How to Scale Your Model — Roofline Analysis (JAX Scaling Book)](https://jax-ml.github.io/scaling-book/roofline/) — лучший наглядный разбор Roofline и арифметической интенсивности.
- [OpenAI Triton — Fused Softmax Tutorial](https://triton-lang.org/main/getting-started/tutorials/02-fused-softmax.html) — официальный разбор написания fused-ядра на Triton.
- [NVIDIA H100 Tensor Core GPU Datasheet](https://resources.nvidia.com/en-us-gpu-resources/h100-datasheet-24306) — официальные спецификации `HBM3`, Tensor Cores и `FP8`/`BF16`.
