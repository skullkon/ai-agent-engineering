# Глава 03. Железо GPU и FlashAttention

**Практическая физика вычислений: почему нейросети упираются в пропускную способность памяти, а не в FLOP/s, и как tiling + online softmax устраняют узкое место $O(L^2)$**

**Источники:** CS336 (Lecture 2, Lecture 5, Lecture 6, Assignment 2: Systems), FlashAttention-1/2 (Dao et al.), Online Softmax (Milakov & Gimelshein, 2018), JAX Scaling Book (Roofline)

> [!NOTE]
> **Суть главы за 30 секунд**
> - За 20 лет пик FLOPs вырос в ~60 000×, а пропускная способность памяти HBM — лишь в ~100×: **почти все узкие места LLM — про пересылку байтов**.
> - Вы научитесь по модели **Roofline** отличать `compute-bound` (`prefill`, обучение, формула $6ND$) от `memory-bound` (`decode`, `softmax`, `RMSNorm`).
> - На игрушечном примере из 4 чисел (`[2, 4]` потом `[6, 2]`) разберём **online softmax** и поймём, как **FlashAttention-2** ускоряет внимание в **5.7×**, делая *на 13% больше* FLOPs.
> - В конце — рабочие шаблоны бенчмаркинга GPU, fused softmax на Triton и скелет FlashAttention-2 на Python.

---

## Почему GPU простаивает при 8% загрузки и зачем знать Memory Wall

Представьте классический инцидент в проде: CPU сервиса загружен на 8%, но p99 latency улетел за 2 секунды, потому что каждый запрос делает десятки мелких round-trip в PostgreSQL без батчинга. **GPU в LLM-сервисах болеет ровно тем же:** пиковые терафлопсы простаивают, пока чип ждёт данные из глобальной памяти (`HBM`).

Понимание анатомии GPU и FlashAttention даёт три прикладных преимущества:

- **Честная диагностика узких мест:** вы перестаёте мерить нагрузку только миллиардами параметров и начинаете отличать `compute-bound` (`prefill`, большие матричные умножения `GEMM`) от `memory-bound` (`decode`, `softmax`, `LayerNorm`, `ReLU`).
- **Грамотный выбор железа и SLO:** понятно, зачем в кластере переплачивают за пропускную способность `HBM` (3.35 TB/s на H100 и 8 TB/s на B200), а не только за сырые FLOP/s.
- **Физика длинного контекста:** вы видите, почему наивный `attention` ломает память квадратично от длины последовательности $L$, а `FlashAttention` сводит память к линейной $O(L)$.

| Бэкенд-аналогия | Эквивалент на GPU | Что оптимизируем |
| :--- | :--- | :--- |
| L1/L2-кэш CPU | Регистры и `SRAM` (`Shared Memory`) на `SM` | Уменьшаем число обращений к медленному слою |
| RAM / сетевой диск | `HBM` (High Bandwidth Memory) | Избегаем лишних round-trip и промежуточных буферов |
| Склейка SQL-запросов | `Operator fusion` (одно Triton-ядро вместо 5) | Убираем промежуточные чтение/запись в `HBM` |
| Streaming cursor | `Tiling` + `online softmax` | Считаем статистику без загрузки всей таблицы |
| Выровненный скан | `Memory coalescing` (транзакции по 128 байт) | Выжимаем реальную скорость шины памяти |

*Обозначения в этой главе (без коллизий): **$L$** — длина последовательности (в токенах), **$N$** — число параметров модели, **$D$** — размер обучающего датасета (в токенах), **$d$** — размерность головы внимания.*

---

## Анатомия GPU: SMs, Tensor Cores и warps против CPU

**CPU** спроектирован под минимальную задержку одного потока (*latency-oriented*): огромные кэши L1/L2/L3, сложное предсказание ветвлений и несколько десятков ядер.

**GPU** спроектирован под максимальную пропускную способность (*throughput-oriented*): вместо сложной логики управления площадь кристалла отдана тысячам простых **АЛУ** (арифметико-логических устройств) и специализированным матричным блокам — **Tensor Cores**.

### Иерархия исполнения: Grid, Block, Warp, Thread

В модели программирования **CUDA** / **Triton** вычисления организованы в четыре уровня:

1. **Thread (поток):** скалярная работа над элементом данных; владеет быстрыми регистрами (до 255 на поток).
2. **Warp (варп):** группа из **32 потоков**, исполняющих **одну и ту же инструкцию синхронно** — модель **SIMT** (*Single Instruction, Multiple Threads*) на одном `SM`.
3. **Thread block / CTA (блок потоков):** группа варпов, **гарантированно запланированная на один `SM`**, которая общается через общую `SRAM` (`Shared Memory`).
4. **Grid (сетка):** вся коллекция блоков, запущенная в рамках одного ядра (`kernel`).

Бэкенд-аналогия: **`SM` — воркер-процесс с локальным Redis в оперативке (`Shared Memory`)**, а **`warp` — группа из 32 жёстко синхронизированных корутин**. Когда один warp ждёт чтения из `HBM` (сотни тактов), планировщик `SM` **мгновенно и бесплатно** переключается на другой готовый warp. Именно массированная очередь варпов прячет задержку памяти.

### Четыре аппаратные ловушки скорости ядра

1. **Control divergence (расхождение веток внутри warp):** если 16 потоков одного варпа пошли в `if A`, а другие 16 — в `else B`, железо выполняет **обе** ветки подряд, маскируя неактивные потоки. Скорость падает вдвое.
2. **Warp occupancy (заселённость `SM`):** регистровый файл на `SM` ограничен (`65 536` 32-битных регистров = `256 KB` на A100/H100/B200). Пример из CS336 Lecture 6:
   - Блок: 128 потоков × 160 регистров = `20 480` регистров на блок.
   - На одном `SM` поместится $\lfloor 65\,536 / 20\,480 \rfloor = 3$ блока.
   - Это $3 \times 128 / 32 = 12$ активных варпов из 64 доступных (`occupancy` $= 12/64 = 18.75\%$). При нехватке варпов `SM` нечем прикрывать задержки `HBM`.
3. **Bank conflicts (конфликты банков в `Shared Memory`):** `SRAM` разбита на **32 банка по 4 байта**; за такт каждый банк обслуживает один адрес. Если 32 потока читают первый столбец матрицы с шагом 32, все обращения бьют в один банк (**32-way conflict**) и выстраиваются в очередь. Лечится через `swizzling` (перемешивание индексов, например `row XOR col`).
4. **Memory coalescing и wave quantization:** обращения 32 потоков к `HBM` склеиваются в **транзакции по 128 байт** (если адреса лежат подряд). На уровне сетки бывает **wave quantization** (хвостовая недозагрузка): если на B200 (`148 SM`) запустить `160` блоков, первая волна займёт все `148 SM`, а вторая — всего `12`, оставив `136 SM` (92% чипа) простаивать.

---

## Иерархия памяти и стена памяти (Memory Wall)

По данным Stanford CS336 (Lecture 5), за 20 лет пиковая вычислительная мощность ускорителей выросла в **~60 000 раз** (~3.0× каждые 2 года), пропускная способность DRAM/HBM — в **~100 раз** (~1.6× каждые 2 года), а межчиповый интерконнект — в **~30 раз** (~1.4× каждые 2 года). Этот разрыв и есть **Memory Wall**.

| Характеристика | A100 (80 GB) | H100 (80 GB) | B200 (192 GB) |
| :--- | :---: | :---: | :---: |
| Количество `SM` | 108 | 132 | 148 |
| Регистры (на 1 `SM`) | 256 KB | 256 KB | 256 KB |
| `L1 cache` + `Shared Memory` (на 1 `SM`) | 192 KB | 256 KB | 256 KB *(+ `TMEM`)* |
| `L2 cache` (общий на чип) | 40 MB | 50 MB | 96–126 MB |
| Объём `HBM` | 80 GB | 80 GB | 192 GB |
| Скорость регистров | ~116 TB/s | ~401 TB/s | ~447 TB/s |
| Скорость `L1` / `SMEM` | ~19 TB/s | ~33 TB/s | ~40 TB/s |
| Скорость `L2` | ~5–8 TB/s | ~12 TB/s | ~17 TB/s |
| Скорость `HBM` | 2.0 TB/s | 3.35 TB/s | 8.0 TB/s |
| Пик **FP32** (dense) | 19.5 TFLOP/s | 67.5 TFLOP/s | 75 TFLOP/s |
| Пик **BF16 / FP16** (dense Tensor Core) | 312 TFLOP/s | 989.5 TFLOP/s | 2 250 TFLOP/s |

> [!NOTE]
> В даташитах H100 и B200 часто пишут «1979 TFLOP/s» и «4.5 PFLOP/s» — это пики с **2:4 sparsity** (аппаратная разреженность, где в каждой четвёрке весов ровно два обязаны быть нулями). Для стандартных плотных (*dense*) LLM реальный потолок ровно вдвое ниже: **989.5 TFLOP/s** на H100 и **2 250 TFLOP/s** на B200. На Blackwell (B200) между регистрами и `SMEM` также добавлена память `TMEM` под Tensor Cores.

```mermaid
flowchart TD
    subgraph SW["Программная иерархия (CUDA / Triton)"]
        direction TB
        G["Grid (весь запуск kernel)"] --> CTA["Thread Block / CTA (группа варпов)"]
        CTA --> W["Warp (32 потока в lockstep / SIMT)"]
        W --> T["Thread (скалярные операции)"]
    end

    subgraph HW["Физическая пирамида памяти GPU"]
        direction TB
        HBM["HBM (80-192 GB, 2-8 TB/s)"] <-->|"128B coalesced"| L2["L2 cache (40-126 MB, 5-17 TB/s)"]
        L2 <--> SMEM["L1 / SMEM на SM (192-256 KB, 19-40 TB/s)"]
        SMEM <-->|"32 banks x 4B"| REG["Registers + Tensor Cores (116-447 TB/s)"]
    end

    G -.->|"распределяется по"| HBM
    CTA -.->|"планируется на 1 SM"| SMEM
    W -.->|"работает с"| REG
```

*Рис. 1. Две параллельные иерархии GPU: программная (слева) и аппаратная память (справа). Разрыв скорости между `HBM` и `SRAM` составляет ~10×, а между `HBM` и регистрами — 50–120×.*

### Форматы чисел: почему BF16 вытеснил FP16

Размер тензоров и трафик `HBM` напрямую зависят от битности числа (`fp32` = 4 B, `fp16`/`bf16` = 2 B, `fp8` = 1 B, `nvfp4` = 0.5 B):

- **FP16** экономит память вдвое против FP32, но имеет узкий диапазон: значение `1e-8` превращается в `0` (*underflow*), ломая градиенты без костыля *loss scaling*.
- **BF16 (brain floating point)** занимает те же **2 байта**, но хранит **полный диапазон экспоненты FP32** (платя меньшей точностью мантиссы, к которой нейросети устойчивы).
- **Mixed precision (стандарт обучения):** веса, активации и градиенты в `BF16`, а состояния оптимизатора **AdamW (`m`, `v`)** — два бегущих средних на каждый параметр (`m` для направления/момента и `v` для дисперсии/масштаба градиента) — и master-веса хранятся в **`FP32`** ради точности мелких шагов.
- **FP8 (`E4M3` / `E5M2`) и NVFP4:** 8-битные форматы с 4 битами экспоненты + 3 мантиссы (**`E4M3`**, точнее для весов/активаций) либо 5 битами экспоненты + 2 мантиссы (**`E5M2`**, шире диапазон для градиентов); на Blackwell добавлен **NVFP4** с блочным масштабом (пример из CS336 L2 — Nemotron 3 Super).

---

## Арифметическая интенсивность и модель Roofline

Главный инструмент анализа — **арифметическая интенсивность (Arithmetic Intensity, AI)**: сколько операций мы делаем на каждый байт, перенесённый через `HBM`:

$$\text{AI} = \frac{\text{FLOPs}}{\text{Bytes transferred (HBM)}}$$

У каждого GPU есть точка перегиба (**ridge point**):

$$\text{AI}_{\text{hw}} = \frac{\text{Peak FLOP/s}}{\text{HBM Bandwidth (B/s)}} \implies \text{AI}_{\text{H100, BF16}} = \frac{989.5 \times 10^{12}}{3.35 \times 10^{12}} \approx \mathbf{295\text{ FLOP/byte}}$$

Чтобы загрузить Tensor Cores на H100, **на каждый считанный или записанный из `HBM` байт нужно сделать минимум 295 операций.**

- Если $\text{AI} < \text{AI}_{\text{hw}}$ — операция **`memory-bound`** (время = `bytes / HBM_BW`, ядра простаивают).
- Если $\text{AI} > \text{AI}_{\text{hw}}$ — операция **`compute-bound`** (время = `FLOPs / peak_FLOPs`).

Показатель качества инженерной оптимизации — **MFU (Model FLOPs Utilization)**:

$$\text{MFU} = \frac{\text{actual FLOP/s}}{\text{promised FLOP/s}} \le \min\!\left(1,\; \frac{\text{AI}}{\text{AI}_{\text{hw}}}\right)$$

### Back-of-the-envelope: разные режимы одного трансформера

Посчитаем `AI` в `BF16` (2 байта на элемент) по материалам CS336 Lecture 2 (здесь $M$ — размер стороны квадратной матрицы):

| Операция | FLOPs | Байты (`HBM` R/W) | $\text{AI}$ (FLOP/byte) | Режим на H100 ($\text{AI}_{\text{hw}} \approx 295$) |
| :--- | :---: | :---: | :---: | :--- |
| `ReLU(x)`, вектор длины $n$ | $n$ | $2n + 2n = 4n$ | **$0.25$** | Жёстко `memory-bound` (MFU < 0.1%) |
| `GELU(x)`, вектор длины $n$ | $\sim 20n$ | $4n$ | **$\sim 5$** | `memory-bound` (не быстрее `ReLU`) |
| Dot product `x @ w`, длина $n$ | $2n$ | $4n + 2$ | **$\sim 0.5$** | `memory-bound` |
| **GEMV** `x @ W` ($1\times n$ на $n\times n$) | $2n^2$ | $2n^2 + 4n$ | **$\approx 1$** | **`memory-bound`** (типичный LLM `decode`) |
| **GEMM** `X @ W` ($M\times M$ на $M\times M$) | $2M^3$ | $3 \times 2M^2 = 6M^2$ | **$\approx M/3$** | `compute-bound` при $M \ge 1024$ ($\text{AI} \approx 341$) |

> [!IMPORTANT]
> **Главный практический вывод (и формула бюджета обучения):**
> - **Обучение и `prefill`** — это большие матричные умножения (**GEMM**), они `compute-bound`. Один проход обучения стоит примерно **$C \approx 6ND$ FLOPs**, где **$N$** — число параметров модели, **$D$** — число обучающих токенов (`2ND` на forward-проход и `4ND` на backward-проход: градиенты по входам и по весам).
> - **Генерация по одному токену (`decode`, batch = 1)** — это матрично-векторное умножение (**GEMV**) с $\text{AI} \approx 1$. Она **на 99% ограничена шиной `HBM`**. Чтобы сдвинуть `decode` в `compute-bound`, инференс-движки используют **continuous batching** (объединяя $B$ запросов, мы превращаем GEMV обратно в GEMM с $\text{AI} \approx B$).

### Насколько точны оценки «на салфетке»

Задача из CS336 Lecture 2: **сколько дней обучается модель 70B ($N = 70\times 10^9$) на 15T токенов ($D = 15\times 10^{12}$) на 1 024 × H100 при MFU = 50%?**

- Полный бюджет: $C = 6ND = 6 \times 70\times 10^9 \times 15\times 10^{12} = 6.3 \times 10^{24}\text{ FLOPs}$.
- Мощность кластера за сутки: $1024 \times 989.5\times 10^{12} \times 0.5 \times 86\,400 \approx 4.38 \times 10^{22}\text{ FLOP/day}$.
- Время: $6.3\times 10^{24} / 4.38\times 10^{22} \approx \mathbf{144\text{ дня}}$ (~4.8 месяца).

А сколько параметров максимум влезет на **8 × H100 (80 GB)** с AdamW без учёта активаций? При смешанной точности каждый параметр занимает $2\text{ (bf16 weights)} + 2\text{ (bf16 grads)} + 8\text{ (fp32 moments } m, v\text{)} = 12$ байт (или 16 байт с отдельной fp32-копией master-весов). Итого $(8 \times 80\text{ GB}) / 12\text{ B} \approx 53\text{B}$ параметров — строгий верхний потолок.

---

## Слияние операторов (Operator Fusion) и интуиция Triton

Посмотрим, почему наивный PyTorch-код теряет скорость даже на простых функциях. В `naive_softmax` (CS336 Lecture 6) для матрицы $M \times K$ PyTorch запускает 5 отдельных CUDA-ядер:

1. `x_max = x.max(dim=1)` — читает $MK$, пишет $M$.
2. `x = x - x_max[:, None]` — читает $MK + M$, пишет $MK$.
3. `num = torch.exp(x)` — читает $MK$, пишет $MK$.
4. `den = num.sum(dim=1)` — читает $MK$, пишет $M$.
5. `y = num / den[:, None]` — читает $MK$, пишет $MK$.

**Итого:** $5MK + 2M$ чтений и $3MK + 2M$ записей в `HBM` ($\approx 8MK$ обращений), хотя математически достаточно **1 чтения ($MK$) и 1 записи ($MK$)** — потенциал ускорения в **4×** только за счёт экономии шины.

Точно так же в `naive_gelu` каждое действие (`x^2`, `x^3`, `tanh`, `* 0.5`) гоняет тензор через `HBM`. `torch.compile` или ручное **fused-ядро** склеивает всю цепочку в одно ядро: прочитали один раз в регистры/`SRAM`, посчитали, записали один раз.

**CUDA против Triton:**
- **CUDA:** вы программируете **один поток (`thread`)**, вручную управляя `shared memory`, барьерами и регистрами. Максимум контроля и боли.
- **Triton (OpenAI):** вы мыслите на уровне **блока потоков (`CTA`)** и тайлов (`tl.load`, `tl.dot`, `tl.max`, `tl.store`). Компилятор сам генерирует **PTX** (промежуточный виртуальный ассемблер GPU NVIDIA), coalescing и раскладку памяти.

---

## FlashAttention-1/2: тайлинг и online softmax

В стандартном (vanilla) `attention` для матриц $Q, K, V \in \mathbb{R}^{L \times d}$ вычисляется:

$$S = \frac{QK^\top}{\sqrt{d}} \in \mathbb{R}^{L \times L}, \qquad P = \text{softmax}(S) \in \mathbb{R}^{L \times L}, \qquad O = PV \in \mathbb{R}^{L \times d}$$

**Главная беда — материализация матрицы $L \times L$ в `HBM`.** На длинном контексте ($L = 32\,768$ или $128\,000$) матрицы $S$ и $P$ (для каждой головы и запроса) мгновенно выедают десятки гигабайт `HBM`, превращая внимание в тяжёлый `memory-bound` затор.

![Сравнение наивного attention с многократными round-trip матрицы N x N в HBM и FlashAttention с тайлингом в SRAM](../assets/images/01-gpu-memory-wall.png)

*Наивный `attention` (слева) постоянно пишет и перечитывает квадратичную матрицу через узкую шину `HBM`. `FlashAttention` (справа) грузит $Q, K, V$ тайлами в быструю `SRAM`, считает `softmax` и умножение на лету и не сохраняет полную матрицу в `HBM`. (На самой иллюстрации длина последовательности обозначена как `N` — в тексте и формулах главы это $L$.)*

### Игрушечный пример Online Softmax на 4 числах (перед формулами)

Обычный стабильный `softmax` требует заранее знать максимум по **всей** строке. Как посчитать его по частям (тайлам), не видя хвоста? Проследим на строке `[2, 4, 6, 2]`, приходящей двумя блоками:

1. **Блок 1 `[2, 4]`:** текущий максимум $m_1 = \max(2, 4) = 4$. Считаем $\tilde{P}_1 = [e^{2-4}, e^{4-4}] \approx [0.1353, 1.0000]$, сумма знаменателя $l_1 = 1.1353$.
2. **Блок 2 `[6, 2]`:** пришёл новый максимум $m_2 = \max(4, 6) = 6$. Старые числа были посчитаны с «неправильной» базой `4`, поэтому считаем **поправочный скаляр** $\alpha = e^{m_1 - m_2} = e^{4 - 6} \approx 0.1353$.
3. **Новые части:** для блока 2 считаем $\tilde{P}_2 = [e^{6-6}, e^{2-6}] \approx [1.0000, 0.0183]$.
4. **Обновляем сумму:** $l_2 = \alpha \cdot l_1 + \text{sum}(\tilde{P}_2) \approx 0.1353 \times 1.1353 + 1.0183 = \mathbf{1.1720}$.
5. **Сверка:** точный полный знаменатель для `[2, 4, 6, 2]` с максимумом `6` равен $e^{-4} + e^{-2} + e^0 + e^{-4} = \mathbf{1.1720}$ — совпадение до четвёртого знака. Точно так же на каждом шаге старый аккумулятор выхода $O_{\text{prev}}$ просто умножается на скаляр $\alpha$.

### Три кита FlashAttention (Dao et al., 2022–2023)

1. **Tiling (тайлинг):** $Q$ режется на блоки $B_q \times d$, а $K, V$ — на блоки $B_k \times d$. Промежуточные матрицы $S_i^{(j)} = Q_i (K^{(j)})^\top / \sqrt{d}$ размера $B_q \times B_k$ живут только в `SRAM`/регистрах.
2. **Online Softmax (Milakov & Gimelshein, 2018):** для каждой строки тайла $Q_i$ держим бегущий максимум $m_{\text{prev}}$, сумму экспонент $l_{\text{prev}}$ и аккумулятор $O_{\text{prev}}$. На приходе нового тайла $(K^{(j)}, V^{(j)})$:

$$m_{\text{new}} = \max\!\left(m_{\text{prev}},\; \text{rowmax}\!\left(S_i^{(j)}\right)\right), \qquad \alpha = \exp\!\left(m_{\text{prev}} - m_{\text{new}}\right)$$

$$\tilde{P}_i^{(j)} = \exp\!\left(S_i^{(j)} - m_{\text{new}}\right), \qquad l_{\text{new}} = \alpha \cdot l_{\text{prev}} + \text{rowsum}\!\left(\tilde{P}_i^{(j)}\right)$$

$$O_{\text{new}} = \alpha \cdot O_{\text{prev}} + \tilde{P}_i^{(j)} V^{(j)}$$

После всех $T_k$ тайлов выполняем **одно** финальное деление: $O_i = O_{\text{final}} / l_{\text{final}}$.

3. **Recomputation (перевычисление в backward):** вместо сохранения гигантских матриц $S$ и $P$ размера $O(L^2)$ сохраняем только компактный вектор **`logsumexp`** длины $L$: $\text{lse}_i = m_{\text{final}} + \log(l_{\text{final}})$. На обратном проходе тайлы пересчитываются прямо в `SRAM` — тратим чуть больше дешёвых FLOPs, чтобы на порядок срезать дорогой трафик `HBM`.

```mermaid
flowchart TD
    subgraph HBM["HBM (большая, медленная память)"]
        direction LR
        Q["Q tile i (Bq x d)"]
        KV["K, V tile j (Bk x d)"]
        O_OUT["Выход O_i + вектор logsumexp"]
    end

    subgraph SRAM["SRAM + Registers (внутри одного SM)"]
        direction LR
        S["S_ij = Q_i @ K_j^T / sqrt(d)"] --> MS["Online softmax: m_new, alpha, P_tilde"]
        MS --> ACC["alpha * O_prev + P_tilde @ V_j"]
    end

    Q -->|"1 загрузка"| S
    KV -->|"цикл j = 1..Tk"| S
    KV -->|"цикл j = 1..Tk"| ACC
    ACC -->|"финальное O / l"| O_OUT
```

*Рис. 2. Поток данных во forward-проходе FlashAttention-2. Матрица $L \times L$ никогда не записывается в `HBM`.*

### Что показывает бенчмарк (CS336 Lecture 5, GPT-2)

| Метрика (Attention на GPT-2) | Standard Attention (PyTorch) | FlashAttention | Изменение |
| :--- | :---: | :---: | :---: |
| Вычисления (GFLOPs) | 66.6 | **75.2** | **+13%** (recomputation) |
| Трафик `HBM` R/W (GB) | 40.3 | **4.4** | **−9.2×** |
| Время работы (ms) | 41.7 | **7.3** | **5.7× быстрее** |

Сделав **больше** арифметики, ядро ускорилось в **5.7 раза**. Лучшее доказательство закона Memory Wall.

### Что улучшил FlashAttention-2

- **Перестановка циклов:** внешний цикл идёт по тайлам $Q$ (и параллелится ещё и по длине $L$), а внутренний — по $K, V$. Каждый блок держит `O_i` в регистрах до самого конца.
- **Минимум non-matmul FLOPs:** деление `O_i / l_i` вынесено из внутреннего цикла — Tensor Cores в ~16× быстрее обычных векторных АЛУ.
- **Распределение варпов (split-Q вместо split-K):** меньше синхронизации через `shared memory`. Итог — **50–73%** пикового FLOP/s на A100.

---

## Бенчмаркинг CUDA, fused softmax на Triton и цикл FlashAttention-2

### 1. Правильный бенчмаркинг GPU (без самообмана)

Запуск CUDA-ядра **асинхронен**: Python лишь кладёт задачу в очередь. Поэтому `time.time()` без `synchronize()` замерит только оверхед CPU. Шаблон из CS336 Lecture 6:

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

Адаптировано из `lecture_06.py`: один блок целиком забирает строку в регистры/`SRAM`, выполняет `max -> exp -> sum -> деление` **без возврата в `HBM`** и пишет результат один раз:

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

    # 1. Одно coalesced-чтение всей строки из HBM (хвост маскируем -inf)
    x_ptrs = x_ptr + row_idx * x_row_stride + col_offsets
    x_row = tl.load(x_ptrs, mask=mask, other=float("-inf"))

    # 2. Все операции в регистрах / SRAM (0 обращений к HBM)
    x_row = x_row - tl.max(x_row, axis=0)
    numerator = tl.exp(x_row)
    denominator = tl.sum(numerator, axis=0)
    y_row = numerator / denominator

    # 3. Одна запись обратно в HBM
    y_ptrs = y_ptr + row_idx * y_row_stride + col_offsets
    tl.store(y_ptrs, y_row, mask=mask)
```

### 3. Скелет FlashAttention-2 Forward (Algorithm 1 на понятном Python)

Точный тайловый цикл из CS336 Assignment 2 (в реальном Triton-ядре внутренний цикл крутится над тайлами в `SRAM` через `tl.dot` на Tensor Cores):

```python
import math
import torch

def tiled_flash_attn_forward(Q: torch.Tensor, K: torch.Tensor, V: torch.Tensor,
                             Bq: int = 64, Bk: int = 64):
    L, d = Q.shape  # L — длина последовательности, d — размерность головы
    scale = 1.0 / math.sqrt(d)
    O = torch.empty_like(Q)
    lse = torch.empty(L, device=Q.device, dtype=torch.float32)

    # Внешний цикл по тайлам Q (в Triton каждый тайл = отдельный CTA/блок)
    for i in range(0, L, Bq):
        Qi = Q[i:i + Bq]                                    # [Bq, d] -> грузим 1 раз
        Oi = torch.zeros((Qi.shape[0], d), device=Q.device, dtype=torch.float32)
        li = torch.zeros(Qi.shape[0], device=Q.device, dtype=torch.float32)
        mi = torch.full((Qi.shape[0],), float("-inf"), device=Q.device, dtype=torch.float32)

        # Внутренний цикл по тайлам K, V (для causal attention обрывается при j > i)
        for j in range(0, L, Bk):
            Kj = K[j:j + Bk]                                # [Bk, d]
            Vj = V[j:j + Bk]                                # [Bk, d]
            Sij = (Qi @ Kj.T) * scale                       # [Bq, Bk], только в SRAM

            m_new = torch.maximum(mi, Sij.max(dim=-1).values)
            P_tilde = torch.exp(Sij - m_new[:, None])       # [Bq, Bk]
            alpha = torch.exp(mi - m_new)                   # скалярная поправка к старому max

            li = alpha * li + P_tilde.sum(dim=-1)
            Oi = alpha[:, None] * Oi + (P_tilde @ Vj)       # перемасштабирование + вклад тайла
            mi = m_new

        # Единственная финальная нормализация вне внутреннего цикла
        O[i:i + Bq] = (Oi / li[:, None]).to(Q.dtype)
        lse[i:i + Bq] = mi + torch.log(li)                  # сохраняем logsumexp для backward
    return O, lse
```

---

## Режимы отказа и тихий fallback на квадратичную память

| Подход | Память под attention | Скорость на длинном $L$ | Когда применять |
| :--- | :---: | :---: | :--- |
| Vanilla PyTorch Attention | $O(L^2)$ (OOM при $L \ge 16\text{K}$) | Медленно (`memory-bound`) | Только отладка и юнит-тесты малых тензоров |
| `torch.compile` | Склеивает elementwise/softmax, но не заменяет tiling attention | Средне | Быстрый бесплатный профит на MLP/активациях |
| FlashAttention-2 (Triton / CUDA) | **$O(L)$** (только `Q, K, V, O, lse`) | **5×+ быстрее** за счёт HBM | Стандарт для обучения и `prefill` в проде |

> [!WARNING]
> **Классический сбой в проде (non-contiguous тензоры и тихий fallback):** если после `.transpose()` забыть `.contiguous()` или передать нестандартную плотную маску внимания, PyTorch `scaled_dot_product_attention` тихо откатится с `FlashAttention` на `math`-реализацию с памятью $O(L^2)$ и внезапным `CUDA OOM` на длинном запросе. Логируйте выбранный backend или проверяйте через `torch.profiler`.

Две границы оптимизации, о которых важно помнить:
- **Профилируйте до оптимизации** (`Nsight Systems` / `torch.profiler`): переписывать `ReLU` бессмысленно, если 85% времени уходит на uncoalesced-копирования или `wave quantization`.
- **FlashAttention не спасает `decode` от чтения KV-cache:** он убирает $O(L^2)$ при `prefill` и обучении, но при генерации токена по одному GPU всё равно читает весь KV-cache из `HBM` (для этого нужны `GQA`, `MLA` и `PagedAttention`, см. Главы 02 и 05).

---

## Справочник профилирования: симптом → метрика → действие

| Симптом / задача | Что замерить | Действие |
| :--- | :--- | :--- |
| GPU недозагружен, `MFU < 20%` | `AI = FLOPs / HBM bytes` vs `295 FLOP/byte` (H100 BF16) | Если ниже — вы в `memory-bound`: батчинг, `operator fusion`, квантизация |
| Внезапный `CUDA OOM` на длинном `L` | Активный backend `scaled_dot_product_attention` | Убедитесь, что тензоры `.contiguous()` и не произошёл fallback на `math` |
| Ядро Triton/CUDA вдвое медленнее теории | `occupancy`, `bank conflicts`, `warp divergence`, `grid % num_SM` | Уменьшите регистры на поток, добавьте `swizzling`, выровняйте число блоков под `SM` |
| Замер в Python показывает нереальные мкс | Есть ли `torch.cuda.synchronize()` / `CUDA Event` | Всегда прогревайте и синхронизируйте очередь CUDA перед таймингом |
| Нужно прикинуть срок претрейна до аренды кластера | `6 * N * D / (n_GPU * peak_FLOPs * MFU)` | Закладывайте реалистичный `MFU ≈ 0.45–0.55` |

---

## Первоисточники и что почитать дальше

- [Stanford CS336: Language Modeling from Scratch (Lectures 2, 5, 6 & Assignment 2)](https://stanford-cs336.github.io/) — базовый курс по системной физике LLM.
- [Tri Dao et al. — FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness (2022)](https://arxiv.org/abs/2205.14135) — оригинальная статья про тайлинг, recomputation и IO-complexity.
- [Tri Dao — FlashAttention-2: Faster Attention with Better Parallelism and Work Partitioning (2023)](https://arxiv.org/abs/2307.08691) — улучшение распараллеливания и перестановка циклов Q/K/V.
- [Maxim Milakov, Natalia Gimelshein — Online normalizer calculation for softmax (2018)](https://arxiv.org/abs/1805.02867) — математика инкрементального `softmax` за один проход.
- [How to Scale Your Model — Roofline Analysis (JAX Scaling Book)](https://jax-ml.github.io/scaling-book/roofline/) — лучший наглядный разбор Roofline и арифметической интенсивности.
- [OpenAI Triton — Fused Softmax Tutorial](https://triton-lang.org/main/getting-started/tutorials/02-fused-softmax.html) — официальный разбор написания fused-ядра на Triton.
- [NVIDIA H100 Tensor Core GPU Datasheet](https://resources.nvidia.com/en-us-gpu-resources/h100-datasheet-24306) — официальные спецификации `HBM3`, Tensor Cores и `FP8`/`BF16`.
