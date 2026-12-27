# Глава 02. Архитектура современного Transformer: от GPT-2 к MLA, гибридам и MoE

*Как устроен decoder-only блок в моделях 2025–2026 годов, почему 0.17% FLOPs способны съедать четверть времени выполнения, как DeepSeek-V3 сжимает KV-cache в 57 раз и зачем держать 671B параметров в VRAM, если на токен работает лишь 37B.*

**Источники:** CS336 Spring 2026 (Lecture 1, Lecture 3, Lecture 4), CS329Z (Lecture 2)

> [!NOTE]
> **Суть главы за 30 секунд**
> - Блок современного трансформера работает как HTTP-пайплайн middleware: общая структура (`residual stream`) идёт насквозь, а слои внимания и FFN лишь прибавляют к ней свои поправки.
> - **FLOPs не равны реальному времени:** нормализации дают `0.17%` операций, но съедают `25.5%` runtime из-за лишних проходов по видеопамяти HBM.
> - Вы разберётесь, как **GQA**, **MLA** (сжатие KV-cache в ~57 раз против MHA), гибриды (`Mamba-2`/`GDN`) и **Sparse MoE** экономят память и цену генерации токена.
> - В конце — чистый PyTorch-код (`RMSNorm`, `SwiGLU`, `DeepSeekV3Router` в `fp32`) и калькулятор KV-cache.

---

## Как архитектура блока меняет память, задержку и цену токена

Выбирая модель для продакшена (API или self-hosted в vLLM/SGLang), легко смотреть только на бенчмарки и число параметров `N`. Но в железе скорость, память и цена запроса определяются **архитектурой внутри одного блока**:

- **KV-cache per token** задаёт, сколько одновременных пользователей поместится на один узел H100/H200 без OOM (аналог `memory-per-connection` в PostgreSQL или Nginx).
- **Arithmetic intensity** (сколько арифметических операций `FLOPs` приходится на байт, прочитанный из видеопамяти **HBM**) определяет, упрётесь ли вы в ядра или в шину памяти — **FLOPs не равны runtime**.
- **Active vs Total parameters** в **Mixture-of-Experts (MoE)** разделяют требования к **VRAM** (все веса должны лежать в памяти) и к **работе на один токен** (читается лишь малая доля экспертов).
- **Гибридные слои** (`sliding window`, `Mamba-2`, `Gated DeltaNet`) меняют рост памяти состояния с линейного $O(n)$ на константный $O(1)$ для большинства слоёв, кратно ускоряя длинные агентные трейсы.

---

## Ментальная модель блока за 10 строк: middleware-конвейер

Прежде чем разбирать формулы, представьте один слой трансформера как **цепочку Go/Express middleware** над одной общей структурой `state`:

1. На вход модели приходит массив векторов `x` (по одному вектору шириной $d_{\text{model}}$ на каждый токен). Это **`residual stream`** — «общая шина данных» (аналог `Context` / `struct` в бэкенд-пайплайне).
2. Каждый блок трансформера (их обычно 32–80 подряд) **не затирает `x`**, а читает его *нормализованную копию*, вычисляет поправку (*delta*) и делает `x = x + delta`.
3. Внутри блока ровно **два middleware**:
   - **Attention** (общение *между* токенами): каждый токен подглядывает в прошлые токены и дописывает себе найденный контекст (`x = x + attn(norm(x))`).
   - **FFN / MoE** (локальное вычисление *внутри* одного токена): независимый «микро-MLP» переваривает накопленные факты (`x = x + ffn(norm(x))`).
4. Эволюция с 2019 по 2026 год свелась к двум вещам: **не ставить нормализацию прямо на главную шину `x`** (чтобы градиенты шли без искажений) и **гонять меньше байтов между HBM и быстрой SRAM**.

*(Граница аналогии: в обычном middleware порядок шагов жёсткий и каждый шаг правится независимо; здесь все поправки обучаются совместно через градиенты, поэтому малый сдвиг масштаба активаций накапливается на глубине 60–80 слоёв.)*

```mermaid
flowchart TD
    subgraph G2["GPT-2 (2019): Post-LN"]
        direction TB
        A0["x_l (вход)"] --> A1["Causal MHA (bias)"]
        A0 -->|"residual bypass"| A2
        A1 --> A2["Add + LayerNorm"]
        A2 --> A3["FFN GeLU (4d, bias)"]
        A2 -->|"residual bypass"| A4
        A3 --> A4["Add + LayerNorm"]
    end

    subgraph MOD["Современный блок (Llama-3 / Qwen-3 / DeepSeek-V3): Pre-Norm"]
        direction TB
        B0["x_l (residual stream)"] --> B1["RMSNorm (no bias)"]
        B1 --> B2["GQA или MLA + RoPE + QK-Norm"]
        B0 -->|"чистый residual bypass"| B3
        B2 --> B3["Add (+)"]
        B3 --> B4["RMSNorm (no bias)"]
        B4 --> B5["SwiGLU Dense или Sparse MoE"]
        B3 -->|"чистый residual bypass"| B6
        B5 --> B6["Add (+) -> x_l+1"]
    end
```

*Боковые стрелки `residual bypass` показывают главное отличие: в современном блоке магистраль данных `x` остаётся чистой от входа до самого конца сети — слои только прибавляют к ней свои поправки.*

---

## Анатомия блока: нормализация, стабильность и FFN

### 1. Post-Norm против Pre-Norm (и non-residual post-norm)

В оригинальном Transformer (2017) `LayerNorm` стоял прямо на основной магистрали после сложения (`Post-LN`). Из-за этого градиенты затухают в нижних слоях, возникают всплески нормы градиентов и требуется хрупкий *warmup* (плавный разгон шага обучения).

Переход к **`Pre-LN`** оставил `residual stream` нетронутым: нормализация применяется *до* подслоя (`attention` или `FFN`), и только в конце всей сети стоит финальная норма.

Новые модели (`Grok`, `Gemma 2`, `OLMo 2/3`) добавили **double norm / non-residual post-norm**: вторая нормализация ставится *на выходе* подслоя, но строго **до** прибавления к `residual stream`. Масштаб активаций под контролем, а главная магистраль остаётся чистой.

### 2. LayerNorm против RMSNorm: почему FLOPs врут

`LayerNorm` вычитает среднее, делит на стандартное отклонение, умножает на обучаемый масштаб $\gamma$ и прибавляет сдвиг $\beta$. **`RMSNorm`** (Zhang & Sennrich, 2019) выкидывает центрирование по среднему и смещение $\beta$:

$$\mathrm{RMSNorm}(x) = \frac{x}{\sqrt{\frac{1}{d}\sum_{i=1}^{d} x_i^2 + \epsilon}} \odot \gamma$$

Здесь знак **`⊙`** означает **поэлементное умножение** (произведение Адамара: `i`-я координата вектора умножается на `i`-ю координату $\gamma$), а $\epsilon$ (обычно `1e-6`) защищает от деления на ноль.

Казалось бы, экономия копеечная. Но замер **Ivanov et al. (2023)** (CS336 Lecture 3) показывает главный практический результат — **профилирование по FLOPs обманывает**:

| Класс операций | Доля FLOPs | Доля реального Runtime | Арифметическая интенсивность |
| :--- | :---: | :---: | :--- |
| **Матричные умножения** (tensor contractions) | `99.80%` | `61.0%` | высокая (напр. MHA `153` FLOP/byte) |
| **Статистическая нормализация** (LayerNorm/RMSNorm) | `0.17%` | **`25.5%`** | низкая (`3.5` FLOP/byte) |
| **Поэлементные операции** (Add, Dropout, активации) | `0.03%` | **`13.5%`** | очень низкая (`1/3` FLOP/byte) |

`RMSNorm` и отказ от `bias`-слагаемых во всех линейных слоях выигрывают wall-clock время не за счёт арифметики, а потому что **гоняют меньше байтов через HBM**. На бэкенде один лишний `SELECT` без индекса в OLTP-базе точно так же может съесть 25% задержки при нулевом вкладе в CPU.

### 3. Трюки стабильности softmax

У огромных моделей всплески loss и градиентов (сравните в CS336 Lecture 3 стабильный `OLMo 2` против пилообразных скачков `OLMo 1`) почти всегда рождаются в **экспонентах `softmax`**:

- **QK-Norm** (Dehghani et al., 2023; `OLMo 2/3`, `Gemma 2/4`, `Qwen 3`): применяет `RMSNorm` отдельно к векторам запросов `Q` и ключей `K` перед скалярным произведением, не давая attention-логитам взрываться.
- **Z-loss** (`PaLM`, `OLMo 2/3` с весом $10^{-5}$): добавляет штраф $\alpha \cdot \log^2 Z(x)$ к выходному `cross-entropy`, где $Z(x) = \sum_r e^{U_r(x)}$ — знаменатель `softmax`, а **$U_r(x)$** — сырой логит $r$-го токена словаря на выходе `lm_head`. Штраф удерживает масштаб логитов около нуля.
- **Logit soft-capping** (`Gemma 2/4`): мягко ограничивает логиты функцией `soft_cap * tanh(logits / soft_cap)` (например, `50.0` в attention и `30.0` на выходе), предотвращая численное переполнение.

### 4. Эволюция FFN: ReLU, GeLU и SwiGLU

В классическом FFN (`GPT-2/3`, ранний `PaLM`) скрытый слой имеет ширину $d_{\text{ff}} = 4 d_{\text{model}}$, то есть две матрицы $W_1, W_2$ содержат $2 \cdot d_{\text{model}} \cdot 4 d_{\text{model}} = 8 d_{\text{model}}^2$ параметров.

Почти все современные модели после 2023 года используют гейтированные блоки **`SwiGLU`** (Shazeer, 2020; или `GeGLU` в семействе Gemma):

$$\mathrm{FFN}_{\mathrm{SwiGLU}}(x) = \big(\mathrm{SiLU}(x W_{\text{gate}}) \odot (x W_{\text{up}})\big) W_{\text{down}}, \qquad \mathrm{SiLU}(z) = z \cdot \sigma(z)$$

Обозначения: **`⊙`** — поэлементное умножение («ворота» `gate` поэлементно пропускают или приглушают сигналы ветки `up`), а **`σ(z)`** — **сигмоида** $\frac{1}{1 + e^{-z}}$, сжимающая число в интервал $(0, 1)$.

Поскольку здесь **три** матрицы вместо двух, чтобы сохранить тот же бюджет параметров и FLOPs ($8 d_{\text{model}}^2$), внутреннюю ширину сжимают на $2/3$:

$$d_{\text{ff}} = \frac{8}{3} d_{\text{model}} \approx 2.67\, d_{\text{model}}$$

На практике $d_{\text{ff}}$ округляют до кратности `64`/`128`/`256` ради выравнивания матричных блоков GPU (Tensor Cores). Отсюда коэффициенты `2.6875` в Llama-1 70B и `2.67` в Qwen 14B; `Gemma 4` и `Llama-3 8B` допускают более широкий ratio `3.5`–`4.0`.

---

## Позиционные кодирования: от синусоид к RoPE

Само по себе внимание (**attention**) не знает порядка токенов: оно видит вход как неупорядоченное множество. Чтобы вернуть позиции:

- **Синусоидальные (2017)** и **обучаемые абсолютные (GPT-1/2/3)** просто *прибавляют* вектор позиции к эмбеддингу токена ($x_i + p_i$). При сравнении векторов возникают паразитные перекрёстные члены, а экстраполировать за длину обучающей выборки почти невозможно.
- **RoPE — Rotary Position Embedding** (Su et al., 2021) решает задачу геометрически: сходство двух токенов после кодирования должно зависеть **только от относительного расстояния $(i - j)$**:
  $$\langle f(x, i), f(y, j) \rangle = g(x, y, i - j)$$

Здесь **`⟨a, b⟩`** обозначает **скалярное произведение векторов** (*dot product*, т. е. $\sum_k a_k b_k$ — меру их сонаправленности).

Как этого добиться? Координаты векторов `Q` и `K` разбиваются на пары $(x_{2k}, x_{2k+1})$, и каждая пара **поворачивается в 2D-плоскости** на угол $m \cdot \theta_k$, где $m$ — позиция токена, а частоты убывают геометрически $\theta_k = b^{-2k/d}$ (классическая база $b = 10\,000$). При скалярном произведении общий поворот сокращается, и абсолютные углы $i\theta_k$ и $j\theta_k$ схлопываются в относительную разность $(i - j)\theta_k$:

- **Высокочастотные пары** крутятся быстро — кодируют **локальный синтаксис** (соседние 1–10 токенов).
- **Низкочастотные пары** крутятся медленно — кодируют **дальний контекст**.
- **Растяжение окна** с `8K` до `128K`–`1M`: увеличивают базу частот $\theta$ (до $5 \cdot 10^5$ в OLMo 3) и применяют масштабирование частот **YaRN**.
- **Тренд 2025–2026:** **p-RoPE** (partial RoPE в `Gemma 4` и `Qwen 3.5` — вращается только часть координат, остальные несут чистую семантику) и чередование RoPE с **NoPE** (в `Cohere Command A` каждый 4-й глобальный слой вообще без позиционного кодирования).

---

## Эволюция внимания для инференса: MHA, GQA, MQA и MLA

На этапе **`prefill`** (параллельное чтение промпта) GPU отлично загружен: упираемся в вычисления (*compute-bound*). На этапе **`decode`** (генерация по 1 токену) всё переворачивается: ради каждого нового токена приходится вычитывать из HBM **весь KV-cache** прошлых `n` токенов (*memory-bandwidth bound*).

Чтобы сжать KV-cache, эволюция пошла от раздельных голов внимания (где у каждой головы `Q` своя пара `K` и `V`) к групповому разделению и **латентному сжатию** в DeepSeek:

```mermaid
flowchart TD
    MHA["MHA: h голов Q, h голов KV (базовый размер)"]
    GQA["GQA: h голов Q, g групп KV (обычно 8x сжатие)"]
    MQA["MQA: h голов Q, 1 голова KV (h-кратное сжатие)"]
    MLA["MLA (DeepSeek-V2/V3): сжатый латент c_KV (512) + k_R (64)"]
    MHA --> GQA --> MQA
    MHA --> MLA
```

### Почему RoPE мешает MLA — и трюк с decoupling

Идея **Multi-head Latent Attention (MLA)** (DeepSeek-V2, 2024; DeepSeek-V3, 2024): вместо кэширования развёрнутых матриц $K$ и $V$ для всех 128 голов, мы сжимаем скрытое состояние $h_t$ в маленький латентный вектор:

$$c_t^{KV} = W^{DKV} h_t \in \mathbb{R}^{d_c}, \qquad k_t^C = W^{UK} c_t^{KV}, \qquad v_t^C = W^{UV} c_t^{KV}$$

При инференсе **не нужно распаковывать и хранить** $k_t^C$ и $v_t^C$. Матрица $W^{UK}$ алгебраически «поглощается» (*absorbed*) в проекцию запроса $W^Q$ (а $W^{UV}$ — в выходную проекцию $W^O$):

$$\langle h_t W^Q,\; W^{UK} c_s^{KV} \rangle = \langle h_t \big(W^Q W^{UK}\big),\; c_s^{KV} \rangle$$

Но если применить поворот RoPE прямо к $k_t^C$, между $W^Q$ и $W^{UK}$ вклинивается зависящая от позиции матрица поворота, и поглощение ломается. Решение DeepSeek (**decoupled RoPE**): выделить отдельный маленький *не-латентный* ключ $k_t^R \in \mathbb{R}^{d_h^R}$ (общий для всех голов) и крутить RoPE **только** в нём.

### Точный расчёт KV-cache на один токен (`bf16`, 2 байта/элемент)

Сравним реальные конфигурации: **Llama-3-70B** (`n_layers=80`, `n_h=64`, `d_h=128`, GQA `n_kv=8`) и **DeepSeek-V3** (`n_layers=61`, `n_h=128`, `d_h=128`, MLA `d_c=512`, `d_h^R=64`). *(Единицы в таблице двоичные: `КиБ`/`МиБ`/`ГиБ` = $1024 / 1024^2 / 1024^3$ байт.)*

| Архитектура | Формула элементов / токен / слой | KV-cache на 1 токен (все слои, `bf16`) | KV-cache на 1 запрос `128K` токенов |
| :--- | :--- | :--- | :--- |
| **Llama-3-70B (гипот. MHA)** | $2 \times 64 \times 128 = 16\,384$ | `2.50 МиБ` | **`320 ГиБ`** (не влезет даже в 4×H100) |
| **Llama-3-70B (факт. GQA-8)** | $2 \times 8 \times 128 = 2\,048$ | `320 КиБ` | **`40.0 ГиБ`** |
| **Llama-3-70B (гипот. MQA-1)** | $2 \times 1 \times 128 = 256$ | `40.0 КиБ` | **`5.0 ГиБ`** |
| **DeepSeek-V3 (гипот. MHA)** | $2 \times 128 \times 128 = 32\,768$ | `3.81 МиБ` | **`488 ГиБ`** |
| **DeepSeek-V3 (факт. MLA)** | $512 + 64 = \mathbf{576}$ | **`68.6 КиБ`** (~**57×** меньше MHA) | **`8.58 ГиБ`** (почти в **4.7×** меньше 70B GQA) |

> [!TIP]
> Порядок величин: 671-миллиардная **DeepSeek-V3** при контексте `128K` токенов тратит на KV-cache одного пользователя **8.58 ГиБ** в `bf16` — почти в пять раз меньше, чем плотная 70B Llama-3. Для API-провайдеров это напрямую умножает максимальный батч и снижает цену за миллион токенов.

---

## За пределами квадратичного внимания: Linear, Mamba-2, GDN и гибриды

Раз узким местом остаётся квадратичная сложность $O(n^2)$ и линейный рост KV-cache $O(n)$, логичный вопрос — нельзя ли заменить softmax-внимание рекуррентным состоянием фиксированного размера $S_t$?

Если убрать `softmax` из $(QK^\top)V$ и переставить скобки, получаем $Q(K^\top V)$: сложность падает с $O(n^2 d)$ до **$O(n d^2)$**, а вместо растущего кэша мы обновляем одну матрицу памяти фиксированного размера $S_t$ (как бегущий аккумулятор в stream-процессоре):

- **Vanilla Linear Attention:** просто складывает новые пары $(k_t, v_t)$ в $S_t = S_{t-1} + k_t v_t^\top$. Минус: память быстро «забивается» — нет механизма забывания.
- **Mamba-2 (SSM, 2024):** добавляет *forget gate* $\gamma_t \in (0, 1)$ (коэффициент затухания старой памяти), зависящий от входа: $S_t = \gamma_t S_{t-1} + k_t v_t^\top$.
- **Gated DeltaNet (GDN, 2024):** добавляет *дельта-правило* с коэффициентом перезаписи $\beta_t \in (0, 1)$: перед записью новой пары $(k_t, v_t)$ слой аккуратно *стирает старое значение* по направлению ключа $k_t$ (член $(I - \beta_t k_t k_t^\top)$), освобождая ёмкость матрицы $S_t$ для свежих фактов.

Чисто линейные и **SSM** (*State Space Model* — рекуррентные модели с фиксированным состоянием) хуже справляются с точным копированием и поиском «иголки в стоге сена». Поэтому **индустриальный консенсус 2025–2026 годов — гибридное чередование** (обычно пропорция **3:1** или **7:1**):

- **MiniMax-M1:** `7` слоёв Lightning (linear) attention на `1` слой полного softmax-внимания.
- **Nemotron-3-Nano-30B-A3B (NVIDIA):** чередование `Mamba-2` + `MoE` + редких слоёв полного `attention` (~3:1) даёт **`3.3×` throughput** против чистого `Qwen3-30B-A3B` (данные CS336 Lecture 4).
- **Qwen 3.5 / Qwen3-Next:** пропорция **3× Gated DeltaNet + 1× Gated Attention** (с partial RoPE, Zero-Centered RMSNorm и output gate) поверх MoE.
- **DeepSeek Sparse Attention (DSA, DeepSeek-V3.2 / GLM-5):** сохраняет MLA, но добавляет быстрый **FP8 lightning indexer**, который выбирает только `top-k` самых релевантных прошлых токенов.

---

## Sparse Mixture of Experts (MoE): много знаний за мало FLOPs

Идея **MoE** проста: вместо одного гигантского dense-FFN в каждом слое ставится набор из $N_r$ специализированных экспертов (обычно мелких SwiGLU FFN) и легковесный линейный **router**, который для каждого токена активирует только `top-K` экспертов.

```mermaid
flowchart TD
    T["Токен x_t (из residual stream)"] --> R["Router в fp32 (scoring + expert_bias)"]
    R -->|"выбор top-8 из 256"| D["All-to-All dispatch (по NVLink / IB)"]
    T -->|"всегда для каждого токена"| SH["1 Shared Expert (SwiGLU)"]
    D --> E1["Routed Experts (выполняются только 8)"]
    E1 -->|"All-to-All combine + веса"| SUM["Взвешенная сумма (+)"]
    SH --> SUM
    SUM --> OUT["Обратно в residual stream"]
```

### Архитектура DeepSeek-MoE (V1, V2, V3)

Две ключевые инновации, закрепившиеся в индустрии:

1. **Fine-grained experts** (мелкое дробление): вместо `8` крупных экспертов (как в раннем `Mixtral 8x7B`, 2 активных) современные модели дробят FFN на `128`–`384` маленьких экспертов (в **DeepSeek-V3**: `256` routed, `8` active, fine-grained ratio `1/14`). Это даёт комбинаторно больше уникальных маршрутов.
2. **Shared experts** (общие эксперты): `1`–`2` эксперта работают **всегда** для каждого токена. Они берут на себя базовую грамматику и общие паттерны, позволяя routed-экспертам специализироваться без дублирования.

### Балансировка нагрузки: от aux loss к aux-loss-free

Без балансировки роутер схлопывается (**routing collapse**): пара «любимых» экспертов забирает 80%+ всех токенов, а остальные простаивают (как показали эксперименты с OLMoE в CS336 Lecture 4).

- **Классический подход (Switch / DeepSeek v1–v2):** добавляется вспомогательный штраф `aux loss` $\mathcal{L}_{\text{ExpBal}} = \alpha \sum f_i P_i$ (произведение фактической доли токенов на среднюю вероятность роутера). Минус: штраф **конфликтует с основным обучением**, слегка ухудшая **perplexity** (перплексию — $e^{\text{loss}}$, интуитивно «среднее число равновероятных кандидатов на следующий токен»; чем ниже, тем лучше).
- **DeepSeek-V3 (`aux-loss-free` bias):** к скору каждого эксперта прибавляется сдвиг $b_i$, обновляемый *без градиентов*: если эксперт перегружен, $b_i$ слегка уменьшается; если недогружен — увеличивается.
  $$g'_{i,t} = \begin{cases} s_{i,t}, & s_{i,t} + b_i \in \mathrm{TopK}(\{s_{j,t} + b_j\}, K_r) \\ 0, & \text{иначе} \end{cases}$$
  При этом итоговые веса объединения берутся из **несдвинутых** оценок $s_{i,t}$ и перенормируются (в V3 дополнительно оставлен слабый sequence-wise aux loss от перекосов внутри одного документа).

### Системные свойства MoE: дешёвый compute, тяжёлая VRAM и All-to-All

Разберём **DeepSeek-V3 (671B total / 37B active)**:

- **Веса в VRAM:** для загрузки нужны *все* 671B параметров. В родном **`FP8`** (1 байт/параметр) это **~671 ГБ** (`~625 ГиБ`, помещается на 1 узел `8×H200` с 1 128 ГБ HBM3e); в **`BF16`** — **~1 342 ГБ** (нужны уже 2–3 узла).
- **Цена токена при генерации:** на каждый токен из HBM читается только **~37B активных параметров** (`~37 ГБ` в FP8 вместо `671 ГБ` — в **18× меньше** трафика памяти и FLOPs).
- **Точность роутера (`fp32`, `sigmoid` vs `softmax`):** при распределённом **Expert Parallelism (EP)** токены рассылаются между GPU операцией **`All-to-All`**. Zoph et al. (2022) показали, что при `softmax`-роутинге ошибка округления `bf16` всего на `0.5` около `128.5` искажает веса на 36%. Поэтому роутинг **всегда считают в `float32`**. В DeepSeek-V3 дополнительно заменили `softmax` на независимый **`sigmoid`** для каждого эксперта (с последующей перенормировкой выбранных top-K весов — именно этот вариант показан ниже в классе `DeepSeekV3Router`).

> [!WARNING]
> **Скрытая стохастичность MoE на продакшене:** при включённом **`capacity factor`** (жёстком лимите числа токенов на одного эксперта в батче, например `1.25×` от среднего) переполнение буфера происходит **на уровне всего батча**. Длинный или необычный запрос соседнего пользователя способен вызвать сброс (*token dropping*) *вашего* токена — и ответ перестанет быть детерминированным даже при `temperature = 0`.

---

## Ландшафт открытых моделей 2025–2026 годов

Таблица собрана по материалам CS336 Spring 2026 (Lectures 1, 3, 4) и открытым техрепортам семейств (аббревиатура **MTP** — *Multi-Token Prediction*, дополнительная голова при обучении, предсказывающая сразу несколько следующих токенов для ускорения генерации и роста качества):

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

## Реализация RMSNorm, SwiGLU, fp32-роутера и калькулятора KV-cache

Ниже — самодостаточный PyTorch-код с **RMSNorm**, **SwiGLU**, **DeepSeek-V3 aux-loss-free роутером** (`fp32` + `sigmoid` + перенормировка top-K) и **калькулятором KV-cache** для прикидки железа под любой запрос.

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
    """Упрощённый aux-loss-free top-k роутер в float32 (sigmoid + перенормировка)."""
    def __init__(self, d_model: int, n_routed: int = 256, top_k: int = 8) -> None:
        super().__init__()
        self.top_k = top_k
        self.gate = nn.Linear(d_model, n_routed, bias=False)
        # Динамический bias обновляется вне градиентного спуска (load balancing)
        self.register_buffer("expert_bias", torch.zeros(n_routed, dtype=torch.float32))

    def forward(self, x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        # Роутинг ВСЕГДА в fp32 (защита от ошибок округления bf16)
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
    """Возвращает размер KV-cache в ГиБ (1024^3 байт) для GQA/MQA/MHA или DeepSeek MLA."""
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

## Компромиссы архитектур и когда каждая ломается в продакшне

| Архитектурное решение | Главный плюс | Цена / Trade-off | Когда болит на продакшене |
| :--- | :--- | :--- | :--- |
| **GQA** (`n_kv = 4..8`) | Простота, поддержка везде, 4–8× меньше KV | Слабее сжатие, чем у MLA на `128K+` | Высокий concurrency с длинным системным промптом |
| **MLA** (DeepSeek) | **~57×** меньше KV vs MHA, вес поглощается в `Q`/`O` | Сложнее ядра инференса (нужен FlashMLA) | Старые версии runtime, разворачивающие кэш в памяти |
| **Гибриды (Mamba-2 / GDN)** | $O(1)$ память состояния на рекуррентных слоях | Труднее делать prefix caching и rollback | Агентные деревья / beam search с откатом состояния |
| **Sparse MoE (671B/37B)** | Дешёвый FLOP и чтение HBM на токен | Вся модель нужна в VRAM; `All-to-All`; риск сброса токенов | Мелкий сервер с 1–2 GPU (веса не влезут) |
| **Чрезмерная глубина** (`n_layers >> d_model`) | Выразительность на бумаге | Нельзя распараллелить последовательные слои по GPU | Pipeline parallelism на строгих SLO по TTFT/TPOT |

> [!IMPORTANT]
> При выборе self-hosted модели смотрите на **соотношение `d_model / n_layers`** (aspect ratio, CS336 Lecture 3): оптимальный «коридор» — `100`–`200` (напр. `128` у GPT-3/Qwen/OLMo 3). Слишком глубокие модели хуже масштабируются на кластере из-за последовательной цепочки барьеров.

*Примечание о регуляризации при обучении:* обычный **dropout** на претренинге современных LLM почти исчез (`0.0` у Llama, OLMo, DeepSeek), потому что на триллионах уникальных токенов сеть делает один проход. А вот **weight decay** (`0.1`) оставляют — ради взаимодействия с cosine learning rate schedule и динамики оптимизации (Andriushchenko et al., 2023).

---

## Справочник выбора архитектуры под продакшн-ограничения

| Ограничение / симптом | Что выбирать | Что проверить до деплоя |
| :--- | :--- | :--- |
| Много одновременных длинных сессий (`64K–128K`) | **MLA** (`576` эл./слой) или **FP8 KV** поверх GQA | Поддержка FlashMLA / fused-ядер в вашей версии vLLM/SGLang |
| Нужен минимальный `TPOT` при малом числе активных FLOPs | **Sparse MoE** (`3–37B` active) или гибрид `Mamba-2`/`GDN` 3:1 | Хватает ли **суммарной VRAM** под *все* total-веса (напр. `~671 ГБ` FP8 для DeepSeek-V3) |
| Агент ветвит запросы или нужен rollback состояния | Полное attention (`GQA`/`MLA`) с `RadixAttention` | Ограничения prefix caching и отката на рекуррентных слоях гибридов |
| Требуется строгий детерминизм при `temperature=0` | Dense-модель или MoE без `token dropping` | Не срабатывает ли `capacity factor` под нагрузкой соседних запросов |
| Собственное профилирование / кастомные слои | Смотреть **байты HBM**, не только FLOPs | На долю нормализаций и elementwise приходится до `39%` runtime при `0.2%` FLOPs |

**Где не экономить:** на `fp32`-точности роутера MoE (ошибка округления `bf16` срывает веса до 36%) и на `QK-Norm` / `z-loss` при обучении с нуля.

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
