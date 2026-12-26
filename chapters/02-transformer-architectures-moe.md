# Глава 02. Архитектура современного Transformer: от GPT-2 к MLA, гибридам и MoE

*Как устроен decoder-only блок в моделях 2025–2026 годов, почему 0.17% FLOPs способны съедать четверть времени выполнения, как DeepSeek-V3 сжимает KV-cache в 57 раз и зачем держать 671B параметров в VRAM, если на токен работает лишь 37B.*

**Источники:** CS336 Spring 2026 (Lecture 1, Lecture 3, Lecture 4), CS329Z (Lecture 2)

---

## Зачем это бэкенд-инженеру

Выбирая модель для продакшена (API или self-hosted в vLLM/SGLang), легко смотреть только на столбец «бенчмарки» и число параметров `N`. Но в железе производительность, память и стоимость запроса определяются **архитектурными решениями внутри одного блока**:

- **KV-cache per token** определяет, сколько одновременных пользователей поместится на один узел H100/H200 без OOM и вытеснения запросов (аналог memory-per-connection в PostgreSQL или Nginx).
- **Arithmetic intensity** (FLOPs на байт, прочитанный из HBM) определяет, упрётесь ли вы в вычислительные ядра или в пропускную способность памяти — **FLOPs не равны runtime**.
- **Active vs Total parameters** в Mixture-of-Experts (MoE) разделяют требования к **VRAM** (все веса должны лежать в памяти) и к **вычислениям/пропускной способности на токен** (читается лишь малая доля экспертов).
- **Гибридные слои** (sliding window, Mamba-2, Gated DeltaNet) меняют сложность памяти с линейной $O(n)$ на константную $O(1)$ для большинства слоёв, кратно поднимая throughput на длинных агентных трейсах.

```mermaid
flowchart LR
    subgraph G2["GPT-2 (2019)"]
        direction TB
        A0["x_l (вход)"] --> A1["Causal MHA (bias)"]
        A1 --> A2["Add + Post-LN"]
        A2 --> A3["FFN GeLU (4d, bias)"]
        A3 --> A4["Add + Post-LN"]
    end

    subgraph MOD["Современный блок (Llama-3 / Qwen-3 / DeepSeek-V3)"]
        direction TB
        B0["x_l (residual stream)"] --> B1["RMSNorm (no bias)"]
        B1 --> B2["GQA или MLA + RoPE + QK-Norm"]
        B2 --> B3["Add (в чистый residual)"]
        B3 --> B4["RMSNorm (no bias)"]
        B4 --> B5["SwiGLU Dense или Sparse MoE"]
        B5 --> B6["Add (выход x_l+1)"]
    end
```

Обратите внимание: главный эволюционный тренд с 2019 по 2026 год — это **чистый residual stream** (магистраль градиентов без нормализаций на пути) и **жёсткая экономия перемещения байтов между HBM и SRAM** (CS336 Lecture 3–4).

---

## Анатомия блока: нормализация, стабильность и FFN

### 1. Post-Norm $\rightarrow$ Pre-Norm (и non-residual post-norm)

В оригинальном Transformer (2017) `LayerNorm` стоял прямо на основной магистрали после сложения (`Post-LN`). Из-за этого градиенты затухают в нижних слоях, возникают пики градиентной нормы и требуется хрупкий warmup. Переход к **`Pre-LN`** оставил residual stream нетронутым: нормализация применяется *до* подслоя (`attention` и `FFN`), и только в конце всей сети стоит финальная норма.

Новые модели (`Grok`, `Gemma 2`, `OLMo 2/3`) пошли на шаг дальше — **double norm / non-residual post-norm**: вторая нормализация ставится *на выходе* подслоя, но строго **до** прибавления к residual stream. Это даёт контроль масштаба активаций без порчи магистрали градиентов.

### 2. LayerNorm $\rightarrow$ RMSNorm: почему FLOPs врут

`LayerNorm` вычитает среднее, делит на стандартное отклонение, умножает на $\gamma$ и прибавляет $\beta$. **`RMSNorm`** (Zhang & Sennrich, 2019) выкидывает центрирование по среднему и смещение $\beta$:

$$\mathrm{RMSNorm}(x) = \frac{x}{\sqrt{\frac{1}{d}\sum_{i=1}^{d} x_i^2 + \epsilon}} \odot \gamma$$

Казалось бы, экономия копеечная. Но классический замер из **Ivanov et al. (2023)** (CS336 Lecture 3) показывает ключевой системный урок — **профилирование по FLOPs вводит в заблуждение**:

| Класс операций | Доля FLOPs | Доля реального Runtime | Арифметическая интенсивность |
| :--- | :--- | :--- | :--- |
| **Матричные умножения** (tensor contractions) | `99.80%` | `61.0%` | высокая (напр. MHA `153` FLOP/byte) |
| **Статистическая нормализация** (LayerNorm/RMSNorm) | `0.17%` | **`25.5%`** | низкая (`3.5` FLOP/byte) |
| **Поэлементные операции** (Add, Dropout, активации) | `0.03%` | **`13.5%`** | очень низкая (`1/3` FLOP/byte) |

`RMSNorm` и отказ от `bias`-слагаемых во всех линейных слоях выигрывают wall-clock время не потому, что экономят арифметику, а потому, что **гоняют меньше байтов через HBM** (меньше проходов чтения/записи и меньше тензоров параметров). Аналогично, на бэкенде один лишний `SELECT` без индекса в OLTP-базе может съесть 25% latency при нулевом вкладе в CPU.

### 3. Трюки стабильности softmax

У огромных моделей всплески loss и градиентов (сравните в CS336 Lecture 3 ровную кривую `OLMo 2` против «расчёски» `OLMo 1`) почти всегда рождаются в **экспонентах `softmax`**:

- **QK-Norm** (`Dehghani et al. 2023`, `OLMo 2/3`, `Gemma 2/4`, `Qwen 3`): применяет `RMSNorm` отдельно к `Q` и `K` перед скалярным произведением, не давая attention-логитам взрываться.
- **Z-loss** (`PaLM`, `OLMo 2/3` с весом $10^{-5}$): добавляет штраф $\alpha \cdot \log^2 Z(x)$ к выходному `cross-entropy`, где $Z(x) = \sum e^{U_r(x)}$, удерживая логарифм знаменателя около нуля.
- **Logit soft-capping** (`Gemma 2/4`): мягко ограничивает логиты через `soft_cap * tanh(logits / soft_cap)` (например, `50.0` в attention и `30.0` на выходе), предотвращая численное переполнение.

### 4. Эволюция FFN: ReLU $\rightarrow$ GeLU $\rightarrow$ SwiGLU

В классическом FFN (`GPT-2/3`, `PaLM` early) размерность скрытого слоя $d_{\text{ff}} = 4 d_{\text{model}}$, то есть две матрицы $W_1, W_2$ содержат $2 \cdot d_{\text{model}} \cdot 4 d_{\text{model}} = 8 d_{\text{model}}^2$ параметров.

Почти все современные модели после 2023 года используют гейтированные линейные блоки **`SwiGLU`** (Shazeer, 2020; или `GeGLU` в семействе Gemma):

$$\mathrm{FFN}_{\mathrm{SwiGLU}}(x) = \big(\mathrm{SiLU}(x W_{\text{gate}}) \odot (x W_{\text{up}})\big) W_{\text{down}}, \qquad \mathrm{SiLU}(z) = z \cdot \sigma(z)$$

Поскольку здесь **три** матрицы вместо двух, чтобы сохранить тот же бюджет параметров и FLOPs ($8 d_{\text{model}}^2$), внутреннюю размерность сжимают на $2/3$:

$$d_{\text{ff}} = \frac{8}{3} d_{\text{model}} \approx 2.67\, d_{\text{model}}$$

На практике $d_{\text{ff}}$ округляют до кратности `64`/`128`/`256` ради выравнивания Tensor Cores (отсюда коэффициенты `2.6875` в Llama-1 70B и `2.67` в Qwen 14B; `Gemma 4` и `Llama-3 8B` допускают чуть более широкий ratio `3.5`–`4.0`).

---

## Позиционные кодирования: от синусоид к RoPE

Само по себе внимание (`attention`) **инвариантно к перестановкам** — оно видит вход как множество (set), а не как последовательность. Чтобы вернуть порядок токенов:

- **Синусоидальные (2017)** и **обучаемые абсолютные (GPT-1/2/3)** просто *прибавляют* вектор позиции к эмбеддингу токена ($x_i + p_i$). При скалярном произведении появляются паразитные перекрёстные члены, а экстраполировать за длину обучающей выборки почти невозможно.
- **RoPE — Rotary Position Embedding** (Su et al., 2021) решает задачу геометрически: нужно, чтобы скалярное произведение после кодирования позиции зависело **только от относительного расстояния $(i - j)$**:
  $$\langle f(x, i), f(y, j) \rangle = g(x, y, i - j)$$

Как этого добиться? Координаты векторов `Q` и `K` разбиваются на пары $(x_{2k}, x_{2k+1})$, и каждая пара **поворачивается в 2D-плоскости** на угол $m \cdot \theta_k$, где $m$ — позиция токена, а частоты убывают геометрически $\theta_k = b^{-2k/d}$ (классическая база $b = 10\,000$). Скалярное произведение двух векторов инвариантно к общему повороту, поэтому абсолютные углы $i\theta_k$ и $j\theta_k$ схлопываются в относительную разность $(i - j)\theta_k$.

- Высокочастотные пары крутятся быстро — кодируют **локальный синтаксис** («соседние 1–10 токенов»).
- Низкочастотные пары крутятся медленно — кодируют **дальний контекст**.
- Чтобы растянуть контекст с `8K` до `128K`–`1M`, увеличивают базу частот $\theta$ (например, до $5 \cdot 10^5$ в OLMo 3) и применяют масштабирование частот **YaRN**.
- Свежие модели 2025–2026 годов пошли ещё дальше: **p-RoPE** (partial RoPE в `Gemma 4` и `Qwen 3.5` — вращается только часть координат, остальные несут чистую семантику) и **чередование RoPE с NoPE** (в `Cohere Command A` глобальный каждый 4-й слой вообще без позиционного кодирования).

---

## Эволюция внимания для инференса: MHA $\rightarrow$ MQA $\rightarrow$ GQA $\rightarrow$ MLA

На этапе **`prefill`** (параллельная обработка промпта) GPU отлично загружен: арифметическая интенсивность высокая (compute-bound). На этапе **`decode`** (генерация по 1 токену) всё переворачивается: для каждого нового токена приходится вычитывать из HBM **весь KV-cache** всех предыдущих `n` токенов (memory-bandwidth bound).

Чтобы сжать KV-cache, эволюция пошла от раздельных голов к разделению ключей и значений между группами запросов, а затем — к **латентному сжатию** в DeepSeek:

```mermaid
flowchart LR
    MHA["MHA: h голов Q, h голов KV (база)"] --> GQA["GQA: h голов Q, g групп KV (обычно 8x сжатие)"]
    GQA --> MQA["MQA: h голов Q, 1 голова KV (h-кратное сжатие)"]
    MHA --> MLA["MLA (DeepSeek-V2/V3): проекция в латент c_KV (512) + k_R (64)"]
```

### Почему RoPE мешает MLA — и элегантный трюк с decoupling

Идея **Multi-head Latent Attention (MLA)** (DeepSeek-V2, 2024; DeepSeek-V3, 2024): вместо кэширования огромных развёрнутых матриц $K$ и $V$ для всех 128 голов, мы сжимаем скрытое состояние $h_t$ в маленький латентный вектор:

$$c_t^{KV} = W^{DKV} h_t \in \mathbb{R}^{d_c}, \qquad k_t^C = W^{UK} c_t^{KV}, \qquad v_t^C = W^{UV} c_t^{KV}$$

При инференсе **не нужно распаковывать и хранить** $k_t^C$ и $v_t^C$! Матрица $W^{UK}$ алгебраически «поглощается» (absorbed) в проекцию запроса $W^Q$ (а $W^{UV}$ — в выходную проекцию $W^O$):

$$\langle h_t W^Q,\; W^{UK} c_s^{KV} \rangle = \langle h_t \big(W^Q W^{UK}\big),\; c_s^{KV} \rangle$$

Но если применить RoPE прямо к $k_t^C$, между $W^Q$ и $W^{UK}$ вклинивается зависящая от позиции матрица поворота $R_k$, и поглощение ломается! Решение DeepSeek (**decoupled RoPE**): выделить отдельный маленький *не-латентный* ключ $k_t^R \in \mathbb{R}^{d_h^R}$ (общий для всех голов, без сжатия) и крутить RoPE **только** в нём.

### Точный расчёт KV-cache на один токен (`bf16`, 2 байта/элемент)

Сравним реальные продакшен-конфигурации: **Llama-3-70B** (`L=80`, `n_h=64`, `d_h=128`, GQA `n_kv=8`) и **DeepSeek-V3** (`L=61`, `n_h=128`, `d_h=128`, MLA `d_c=512`, `d_h^R=64`).

| Архитектура | Формула элементов / токен / слой | KV-cache на 1 токен (все слои, `bf16`) | KV-cache на 1 запрос `128K` токенов |
| :--- | :--- | :--- | :--- |
| **Llama-3-70B (гипот. MHA)** | $2 \times 64 \times 128 = 16\,384$ | `2.50 МиБ` | **`320 ГиБ`** (не влезет даже в 4×H100) |
| **Llama-3-70B (факт. GQA-8)** | $2 \times 8 \times 128 = 2\,048$ | `320 КиБ` | **`40.0 ГиБ`** |
| **Llama-3-70B (гипот. MQA-1)** | $2 \times 1 \times 128 = 256$ | `40.0 КиБ` | **`5.0 ГиБ`** |
| **DeepSeek-V3 (гипот. MHA)** | $2 \times 128 \times 128 = 32\,768$ | `3.81 МиБ` | **`488 ГиБ`** |
| **DeepSeek-V3 (факт. MLA)** | $512 + 64 = \mathbf{576}$ | **`68.6 КиБ`** (~**57×** меньше MHA) | **`8.58 ГиБ`** (почти в **4.7×** меньше 70B GQA!) |

> [!TIP]
> Запомните этот порядок величин: 671-миллиардная **DeepSeek-V3** при контексте `128K` токенов тратит на KV-cache одного пользователя **8.58 ГиБ** в `bf16` — почти в пять раз меньше, чем плотная 70B Llama-3! Для высоконагруженных API-провайдеров это напрямую умножает максимальный batch size и снижает цену за миллион токенов.

---

## За пределами квадратичного внимания: Linear, Mamba-2, GDN и гибриды

Раз узким местом остаётся квадратичная сложность $O(n^2)$ и линейный рост KV-cache $O(n)$, логичный вопрос — нельзя ли заменить softmax-внимание рекуррентным состоянием фиксированного размера $S_t$?

### Дуальность линейного внимания

Если убрать `softmax` из $(QK^\top)V$ и переставить скобки по ассоциативности матричного умножения, получаем:

$$Q (K^\top V)$$

Сложность падает с $O(n^2 d)$ до **$O(n d^2)$**. При генерации это записывается как рекуррентное обновление состояния фиксированного размера $S_t$ (без растущего KV-cache!):

- **Vanilla Linear Attention:** $S_t = S_{t-1} + k_t v_t^\top$, выход $y_t = q_t^\top S_t$. Проблема: память быстро «переполняется» без механизма забывания.
- **Mamba-2 (SSM, 2024):** добавляет зависящее от входа затухание $\gamma_t = f(x_t)$ (forget gate):
  $$S_t = \gamma_t S_{t-1} + k_t v_t^\top$$
- **Gated DeltaNet (GDN, 2024):** добавляет *дельта-правило* — перед записью новой ассоциации $(k_t, v_t)$ аккуратно стирает старое значение по направлению ключа $k_t$:
  $$S_t = \gamma_t (I - \beta_t k_t k_t^\top) S_{t-1} + \beta_t k_t v_t^\top$$

Чисто линейные/SSM-модели хуже справляются с точным копированием и «иголкой в стоге сена» (из-за фиксированной ёмкости состояния $S_t$). Поэтому **индустриальный консенсус 2025–2026 годов — гибридное чередование** (обычно пропорция **3:1** или **7:1**):

- **MiniMax-M1:** `7` слоёв Lightning (linear) attention на `1` слой полного softmax-внимания.
- **Nemotron-3-Nano-30B-A3B (NVIDIA):** чередование `Mamba-2` + `MoE` + редких слоёв полного `attention` (~3:1) даёт **`3.3×` throughput** против чистого `Qwen3-30B-A3B` (данные CS336 Lecture 4).
- **Qwen 3.5 / Qwen3-Next:** пропорция **3× Gated DeltaNet + 1× Gated Attention** (с partial RoPE, Zero-Centered RMSNorm и output gate) поверх MoE.
- **DeepSeek Sparse Attention (DSA, DeepSeek-V3.2 / GLM-5):** сохраняет архитектуру MLA, но добавляет быстрый **FP8 lightning indexer** $I_{t,s} = \sum w_{t,j}^I \cdot \mathrm{ReLU}(q_{t,j}^I \cdot k_s^I)$, который выбирает только `top-k` самых релевантных прошлых токенов.

---

## Sparse Mixture of Experts (MoE): много знаний за мало FLOPs

Идея **MoE** проста: вместо одного гигантского dense-FFN в каждом слое ставится набор из $N_r$ специализированных экспертов (обычно мелких SwiGLU FFN) и легковесный линейный **router**, который для каждого токена активирует только `top-K` экспертов.

### Архитектура DeepSeek-MoE (V1 $\rightarrow$ V2 $\rightarrow$ V3)

Две ключевые инновации, закрепившиеся в индустрии:

1. **Fine-grained experts** (мелкое дробление): вместо `8` крупных экспертов как в раннем `Mixtral 8x7B` (2 активных), современные модели дробят FFN на `128`–`384` маленьких экспертов (в **DeepSeek-V3**: `256` routed, `8` active, fine-grained ratio `1/14`), обеспечивая комбинаторно больше уникальных маршрутов.
2. **Shared experts** (общие эксперты): `1`–`2` эксперта активируются **всегда** для каждого токена. Они забирают на себя базовую грамматику и общие паттерны, позволяя routed-экспертам специализироваться без дублирования.

### Балансировка нагрузки: от aux loss к aux-loss-free

Без балансировки роутер схлопывается (**routing collapse**): пара «любимых» экспертов получает 80%+ всех токенов, а остальные простаивают (перекос хорошо виден в экспериментах OLMoE из CS336 Lecture 4).

- **Классический подход (Switch / DeepSeek v1–v2):** добавляется штраф `aux loss` $\mathcal{L}_{\text{ExpBal}} = \alpha \sum f_i P_i$ (произведение фактической доли токенов на среднюю вероятность роутера), плюс device-level balancing. Недостаток: штраф **конфликтует с основным language modeling loss**, слегка ухудшая перплексию.
- **DeepSeek-V3 (`aux-loss-free` bias):** к скору каждого эксперта прибавляется обучаемый без градиентов сдвиг $b_i$:
  $$g'_{i,t} = \begin{cases} s_{i,t}, & s_{i,t} + b_i \in \mathrm{TopK}(\{s_{j,t} + b_j\}, K_r) \\ 0, & \text{иначе} \end{cases}$$
  На каждом шаге если эксперт перегружен, его bias $b_i$ слегка уменьшается; если недогружен — увеличивается. (В V3 дополнительно остаётся минимальный sequence-wise aux loss от перекосов внутри отдельного документа.)

### Системные свойства MoE: дешёвый compute, тяжёлая VRAM и All-to-All

Разберём **DeepSeek-V3 (671B total / 37B active)**:
- **Веса в VRAM:** чтобы просто загрузить модель, нужно разместить *все* 671B параметров. В родном **`FP8`** (1 байт/параметр) это **~671 ГБ** (помещается на 1 узел `8×H200` с 1,128 ГБ HBM3e); в **`BF16`** — **~1,342 ГБ** (нужны уже 2–3 узла!).
- **Стоимость токена при генерации:** на каждый токен из HBM читается только **~37B активных параметров** (`~37 ГБ` в FP8 вместо `671 ГБ` — в **18× меньше** трафика памяти и FLOPs!).
- **Новое узкое место:** при распределённом **Expert Parallelism (EP)** токены приходится пересылать по сети NVLink/InfiniBand между видеокартами операцией **`All-to-All`** (dispatch $\rightarrow$ compute $\rightarrow$ combine). Для стабильности роутера его обычно считают в **`float32`** (иногда с router z-loss), так как ошибка округления `bf16` на `0.5` около значения `128.5` способна исказить `softmax` на 36%! (Zoph et al., 2022).

> [!WARNING]
> **Скрытая стохастичность MoE на продакшене:** при включённом `capacity factor` переполнение буфера эксперта происходит **на уровне всего батча**. Это значит, что длинный или необычный запрос соседнего пользователя в том же батче способен вызвать `token dropping` *вашего* запроса — и ответ перестанет быть детерминированным даже при `temperature = 0`!

---

## Ландшафт открытых моделей 2025–2026 годов

Таблица собрана по материалам CS336 Spring 2026 (Lectures 1, 3, 4) и открытым техрепортам упомянутых семейств:

| Модель | Тип / Параметры (Total / Active) | Внимание и контекст | Эксперты (MoE) / Ключевые фишки |
| :--- | :--- | :--- | :--- |
| **Llama 3 (70B)** | Dense (`70B / 70B`) | GQA (`n_kv=8`), RoPE, `V=128 256` | Pre-RMSNorm, SwiGLU, без bias; базовый ориентир 2024 |
| **Llama 4 Maverick** | MoE | Interleaved локальное + глобальное, RoPE | `128` routed, `1` active + `1` shared (ratio `1/2`) |
| **DeepSeek-V3 / R1** | MoE (`671B / 37B`) | **MLA** (`d_c=512, d_h^R=64`), `61` слой | `256` routed (`8` active) + `1` shared, aux-loss-free, FP8, MTP |
| **DeepSeek-V3.2** | MoE | MLA + **DSA** (FP8 lightning indexer) | Субквадратичный отбор top-k токенов для длинного контекста |
| **Qwen 3 / Qwen 3.5** | Dense и MoE (напр. `397B / 17B`) | 3× **GDN** + 1× Gated Attn (partial RoPE) | QK-Norm, `<think>` режим, Zero-Centered RMSNorm |
| **Kimi K2.5** | MoE (`~1T / 32B`) | **MLA** | `384` routed (`8` active) + `1` shared; длинные агентные трейсы |
| **GLM-5** | MoE (`~744–753B / 40–44B`) | **DSA** (до 1M контекста) | `256` экспертов, top-8 маршрутизация |
| **OLMo 3 (7B / 32B)** | Dense (`7B / 32B`) | 3/4 слоёв **SWA** (`4096`), YaRN на full, $\theta=5\cdot 10^5$ | Полный open-source; QK-Norm, non-residual post-norm, z-loss $10^{-5}$ |
| **Nemotron-3-Nano** | Hybrid MoE (`30B / 3B`) | **Mamba-2** + Attention (~3:1) | `LatentMoE` (сжатие активаций перед All-to-All), `3.3×` throughput |

---

## Практический разбор: архитектура и код

Ниже — чистый, самодостаточный PyTorch-код с **RMSNorm**, **SwiGLU**, **Aux-loss-free MoE роутером** (в `float32`) и **калькулятором KV-cache** для быстрой прикидки железа под любой запрос.

```python
import torch
import torch.nn as nn
import torch.nn.functional as F


class RMSNorm(nn.Module):
    """RMSNorm без центрирования среднего и без bias (экономит чтение HBM)."""
    def __init__(self, d_model: int, eps: float = 1e-6) -> None:
        super().__init__()
        self.eps = eps
        self.weight = nn.Parameter(torch.ones(d_model))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # Считаем дисперсию в fp32 для устойчивости при bf16/fp16 активациях
        x_fp32 = x.float()
        rms = torch.rsqrt(x_fp32.pow(2).mean(dim=-1, keepdim=True) + self.eps)
        return (x_fp32 * rms).type_as(x) * self.weight


class SwiGLU(nn.Module):
    """SwiGLU FFN: три матрицы, без bias, типично d_ff ≈ (8/3) * d_model."""
    def __init__(self, d_model: int, d_ff: int) -> None:
        super().__init__()
        self.w_gate = nn.Linear(d_model, d_ff, bias=False)
        self.w_up = nn.Linear(d_model, d_ff, bias=False)
        self.w_down = nn.Linear(d_ff, d_model, bias=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.w_down(F.silu(self.w_gate(x)) * self.w_up(x))


class DeepSeekV3Router(nn.Module):
    """Упрощённый aux-loss-free top-k роутер в float32 (по CS336 Lecture 4)."""
    def __init__(self, d_model: int, n_routed: int = 256, top_k: int = 8) -> None:
        super().__init__()
        self.top_k = top_k
        self.gate = nn.Linear(d_model, n_routed, bias=False)
        # Динамический bias обновляется вне градиентного спуска (load balancing)
        self.register_buffer("expert_bias", torch.zeros(n_routed, dtype=torch.float32))

    def forward(self, x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        # Роутинг ВСЕГДА в fp32, чтобы избежать 36% искажений softmax в bf16
        logits = F.linear(x.float(), self.gate.weight.float())
        scores = torch.sigmoid(logits)
        biased_scores = scores + self.expert_bias

        _, topk_idx = torch.topk(biased_scores, k=self.top_k, dim=-1)
        # Веса объединения берутся из НЕсдвинутых scores и перенормируются
        topk_weights = torch.gather(scores, dim=-1, index=topk_idx)
        topk_weights = topk_weights / (topk_weights.sum(dim=-1, keepdim=True) + 1e-12)
        return topk_idx, topk_weights.type_as(x)


# --- Бэкенд-калькулятор KV-cache (capacity planning) ---

def kv_cache_gib(
    seq_len: int,
    batch_size: int,
    n_layers: int,
    bytes_per_elem: int = 2,  # bf16 = 2, fp8 = 1
    *,
    n_kv_heads: int | None = None,
    head_dim: int | None = None,
    mla_latent_dim: int | None = None,
    mla_rope_dim: int | None = None,
) -> float:
    """Возвращает размер KV-cache в ГиБ для GQA/MQA/MHA или DeepSeek MLA."""
    if mla_latent_dim is not None and mla_rope_dim is not None:
        elems_per_tok_layer = mla_latent_dim + mla_rope_dim
    else:
        assert n_kv_heads is not None and head_dim is not None
        elems_per_tok_layer = 2 * n_kv_heads * head_dim
    total_bytes = batch_size * seq_len * n_layers * elems_per_tok_layer * bytes_per_elem
    return total_bytes / (1024 ** 3)


if __name__ == "__main__":
    ctx = 131_072  # 128K
    llama3_70b = kv_cache_gib(ctx, 1, n_layers=80, n_kv_heads=8, head_dim=128)
    ds_v3_bf16 = kv_cache_gib(ctx, 1, n_layers=61, mla_latent_dim=512, mla_rope_dim=64)
    print(f"Llama-3-70B GQA-8 (128K, bf16): {llama3_70b:.2f} GiB")
    print(f"DeepSeek-V3 MLA   (128K, bf16): {ds_v3_bf16:.2f} GiB")
```

---

## Подводные камни, trade-offs и режимы отказа

| Архитектурное решение | Главный плюс | Цена / Trade-off | Когда болит на продакшене |
| :--- | :--- | :--- | :--- |
| **GQA** (`n_kv = 4..8`) | Простота, совместимость с любым движком, 4–8× меньше KV | Слабее сжатие, чем у MLA на `128K+` | Высокий concurrency с длинным системным промптом |
| **MLA** (DeepSeek) | **~57×** меньше KV vs MHA, вес поглощается в `Q`/`O` | Сложнее ядра инференса (нужен FlashMLA / absorbed kernels) | Старые версии runtime, работающие с развёрнутым кэшем |
| **Гибриды (Mamba-2 / GDN)** | $O(1)$ память состояния на рекуррентных слоях, высокий throughput | Труднее реализовать prefix caching и rollback ветвлений | Агентные деревья/beam search с откатом состояния |
| **Sparse MoE (671B/37B)** | Дешёвый FLOP и чтение HBM на токен | Вся модель обязательна в VRAM; `All-to-All` трафик; риск token dropping | Мелкий локальный сервер с 1–2 GPU (веса не влезут) |
| **Чрезмерная глубина** (`n_layers >> d_model`) | Выразительность на бумаге | Нельзя распараллелить последовательные слои по GPU (растёт latency) | Pipeline parallelism на строгих SLO по TTFT/TPOT |

> [!IMPORTANT]
> При выборе self-hosted модели смотрите на **соотношение `d_model / n_layer`** (aspect ratio, CS336 Lecture 3): оптимальный «коридор» лежит в районе `100`–`200` (напр. `128` у GPT-3/Qwen/OLMo 3). Слишком глубокие модели хуже масштабируются на кластере из-за последовательной цепочки барьеров между слоями.

> [!NOTE]
> Обычный **dropout** на претренинге современных LLM почти вымер (`0.0` у Llama, OLMo, DeepSeek), потому что на триллионах уникальных токенов сеть делает один проход. А вот **weight decay** (`0.1`) оставляют — не ради борьбы с переобучением, а ради взаимодействия с cosine learning rate schedule и динамики оптимизации (Andriushchenko et al., 2023).

---

## Ключевые выводы (Cheat Sheet)

- Современный блок decoder-only Transformer — это **Pre-RMSNorm + (GQA/MLA + RoPE + QK-Norm) + SwiGLU (или Sparse MoE)** без bias и с чистым residual stream.
- **FLOPs $\neq$ runtime:** по Ivanov et al. (2023) нормализации занимают всего `0.17%` FLOPs, но **`25.5%` времени выполнения** из-за низкой арифметической интенсивности и трафика HBM.
- **SwiGLU** сжимает $d_{\text{ff}}$ с $4 d_{\text{model}}$ до $\approx \frac{8}{3} d_{\text{model}}$, сохраняя бюджет параметров `8 d^2` при стабильном росте качества.
- **RoPE** поворачивает пары координат `Q` и `K` на углы $m\theta_k$, делая внимание зависимым только от относительного сдвига $(i-j)$. Для длинного контекста увеличивают базу $\theta$, добавляют YaRN, p-RoPE или чередуют с NoPE.
- **DeepSeek MLA** сжимает KV-cache до **`576` элементов/токен/слой** (`512` латент + `64` decoupled RoPE) — **~57×** меньше MHA и почти в **4.7×** меньше, чем 70B Llama-3 GQA (`8.58` против `40 ГиБ` на `128K`).
- **Гибридные архитектуры** (3:1 `GDN`/`Mamba-2` + full attention, либо `SWA` + full) снимают квадратичный и memory-wall потолок без потери точности поиска.
- **MoE (DeepSeek-V3: 671B/37B)** даёт качество 671B-модели по цене чтения ~37B весов на токен, но требует **полной VRAM под 671B** (в FP8 ~671 ГБ), **aux-loss-free балансировки** и осторожности с `fp32`-роутером.

---

## Первоисточники и что почитать дальше

- [Stanford CS336 (Spring 2026) — Lecture 3 (Architectures & Hyperparameters) & Lecture 4 (Attention Alternatives & MoE)](https://stanford-cs336.github.io/spring2026/)
- [Zhang & Sennrich (2019) — Root Mean Square Layer Normalization (RMSNorm)](https://arxiv.org/abs/1910.07467)
- [Shazeer (2020) — GLU Variants Improve Transformer (SwiGLU)](https://arxiv.org/abs/2002.05202)
- [Su et al. (2021) — RoFormer: Enhanced Transformer with Rotary Position Embedding (RoPE)](https://arxiv.org/abs/2104.09864)
- [Ainslie et al. (2023) — GQA: Training Generalized Multi-Query Transformer Models](https://arxiv.org/abs/2305.13245)
- [DeepSeek-AI (2024) — DeepSeek-V2 (MLA & DeepSeekMoE)](https://arxiv.org/abs/2405.04434)
- [DeepSeek-AI (2024) — DeepSeek-V3 Technical Report](https://arxiv.org/abs/2412.19437)
- [Wang et al. (2024) — Auxiliary-Loss-Free Load Balancing Strategy for MoE](https://arxiv.org/abs/2408.15664)
- [Dao & Gu (2024) — Transformers are SSMs: Structured State Space Duality (Mamba-2)](https://arxiv.org/abs/2405.21060)
- [Yang et al. (2024) — Gated Delta Networks: Improving Mamba2 with Delta Rule](https://arxiv.org/abs/2412.06464)
- [Meta (2024) — The Llama 3 Herd of Models](https://arxiv.org/abs/2407.21783) · [Qwen Team (2025) — Qwen3 Technical Report](https://arxiv.org/abs/2505.09388)
