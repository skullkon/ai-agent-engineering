# Глава 06. Пост-тренинг, RLVR и reasoning-модели

*Как из «автодополнялки интернета» получают надёжного ассистента и агента: SFT, RLHF/DPO, революция верифицируемых наград (GRPO, Dr. GRPO, CISPO, GSPO), экономика test-time compute и мост к мультимодальности.*

**Источники:** CS336 `lecture_15.pdf` (Mid/Post-training: SFT, RLHF, PPO, DPO), CS336 `lecture_16.pdf` (RLVR, GRPO, DeepSeek-R1), CS336 `cs336_spring2026_assignment5_alignment.pdf` (OLMo-2, RFT, Dr. GRPO, MaxRL, CISPO, GSPO), CS336 `lecture_17.py` (Multimodal Models: CLIP/SigLIP, LLaVA, Qwen-VL, Chameleon), CS329Z `lecture02.pdf` (Reasoning Effort, Repeated Sampling, Self-Consistency).

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Pretrain** даёт знания, **Mid-training** — домен и длинный контекст, **SFT** — формат и tool calling, **RL** — точность и навык рассуждения.
> - **RLVR / GRPO** выкидывает нейросетевую Reward Model и critic, обучая модель на объективных автопроверках (unit-тесты, SQL, математика).
> - На 2-строчном примере разберём скрытый **length bias** ванильного GRPO (почему модель учится «лить воду») и современные правки (**Dr. GRPO**, **MaxRL**, **CISPO**, **GSPO**).
> - Вы узнаете, когда выгоднее **параллельный Best-of-N / Self-Consistency**, чем длинный `<think>`, и как картинки раздувают input-токены в мультимодальных API.

---

## Три задачи пост-тренинга в продакшн-бэкенде

Бэкенд-инженер редко обучает 70B-модель с нуля, но регулярно решает три прикладные задачи пост-тренинга:

1. **Понять, почему «голая» base-модель непригодна в проде.** Пост-тренинг — разница между сырым компилятором и фреймворком с чётким контрактом (`messages` + `tool_calls`).
2. **Выбирать между reasoning-моделью (`o3`, `DeepSeek-R1`, `Claude Thinking`, `reasoning_effort=high`) и обычной.** Длинный след рассуждений `<think>...</think>` легко раздувает выход в 10–50 раз и ломает TTFT/E2E SLO.
3. **Дообучать свои специализированные модели.** В 2025–2026 годах **SFT + RLVR (GRPO)** на задачах с автопроверкой (SQL, pytest, JSON-схемы) по силам обычной продуктовой команде на паре GPU и vLLM.

Бэкенд-аналогии стадий:
- **Pretraining** — загрузка огромного грязного дампа без индексов (цель: **coverage** / охват).
- **Mid-training** — ETL и переиндексация под профиль нагрузки (код, математика, длинный контекст).
- **Post-training (SFT + RL)** — настройка API-схемы, бизнес-правил и **precision** (точности).
- **Test-time compute** — перенос части работы из весов в динамическое планирование при запросе.

---

## Трёхэтапный пайплайн: от base-модели к reasoning-ассистенту

После претрейна base-модель (`OLMo-2`) просто продолжает текст в стиле промпта. На вопрос *«Как отсортировать массив на Python?»* она способна ответить вторым вопросом в стиле форума. Чтобы сделать из неё ассистента, стек проходит три стадии (открытый пример из CS336 Assignment 5 — `OLMo-2-0425-1B`):

1. **Pretraining:** триллионы токенов веба (`OLMo-mix-1124`). Loss — кросс-энтропия на следующий токен: $\mathcal{L}_{\text{CE}} = -\mathbb{E}_{x \sim \mathcal{D}}[\log \pi_\theta(x)]$.
2. **Mid-training (annealing / stage-2):** более чистая смесь (`Dolmino-mix-1124`: ~50% веба + ~50% инструкций, математики, кода, STEM), снижение learning rate и растяжение окна контекста (8K → 32K → 256K).
3. **Post-training:** **SFT** (формат диалога и tools) → **RLHF/DPO** (предпочтения человека) и/или **RLVR** (объективная точность по автопроверкам).

```mermaid
flowchart TD
    subgraph S1["Этапы 1-3: база и формат"]
        direction LR
        PT["1. Pretrain (coverage)"] --> MT["2. Mid-training (код, STEM, ctx)"] --> SFT["3. SFT (chat template, tools)"]
    end
    subgraph S2["Этап 4: выравнивание и рассуждения"]
        direction LR
        RLVR["4b. RLVR / GRPO (тесты, код, мат.)"] -.->|"финальная полировка (как в R1)"| RLHF["4a. RLHF / DPO (тон, безопасность)"]
    end
    SFT --> RLHF
    SFT --> RLVR
    RLHF --> PROD["Production Model / Agent"]
    RLVR --> PROD
```

*Пунктирная стрелка `RLVR -.-> RLHF` отражает практику DeepSeek-R1: после этапа рассуждений с автопроверкой делают короткий проход RLHF, чтобы улучшить читаемость и безопасность ответа.*

---

## SFT: формат, шаблоны диалога и предел имитации

**Supervised Fine-Tuning (SFT)** минимизирует ту же кросс-энтропию, что и претрейн, но *только* по токенам ответа ассистента.

Три инженерных нюанса SFT, на которых чаще всего ошибаются:

1. **Chat Templates и спецтокены.** Диалог склеивается жёсткими разделителями (`<|im_start|>user...<|im_end|>`, `<think>...</think>`). Один лишний перевод строки или токен начала последовательности (**`BOS`**) между train и vLLM молча роняет качество на десятки процентов.
2. **Response Masking (`response_mask`).** Считать loss по промпту пользователя — ошибка: модель будет зубрить вопросы. Маска равна `True` только на токенах ответа и токене конца (**`EOS`**).
3. **Sequence Packing.** Диалоги имеют разную длину (50–8000 токенов); padding сжигает до 70% FLOPs. Packing склеивает несколько диалогов в один тензор с блочно-диагональной маской (или `position_ids` в FlashAttention varlen), не позволяя соседним диалогам «подглядывать» друг в друга.

**Предел SFT:** это *имитация* чужих эталонов. SFT отлично учит **формату и tool calling**, но не позволяет модели превзойти демонстрации. **RL** сэмплирует траектории *от самой модели* и напрямую усиливает верные решения.

---

## Словарь RL-нотации (перед разбором RLHF, DPO и GRPO)

> [!NOTE]
> **Мини-словарь RL-терминов на простом языке**
> - **$\pi_\theta$ (политика):** сама обучаемая LLM с весами $\theta$; $\pi_\theta(y \mid x)$ — вероятность, что модель сгенерирует ответ $y$ на промпт $x$.
> - **$\pi_{\text{ref}}$ (референс):** замороженная копия исходной SFT-модели — «якорь», от которого нельзя далеко уезжать.
> - **`on-policy` / `off-policy`:** в *on-policy* мы учимся строго на **свежих** ответах текущей модели $\pi_\theta$; в *off-policy* переиспользуем старые ответы прошлой версии $\pi_0$ или оффлайн-датасет.
> - **$D_{\text{KL}}(\pi_\theta \| \pi_{\text{ref}})$:** KL-дивергенция — числовой штраф за то, насколько распределение новой модели уехало от референсной.
> - **`baseline` $b(x)$:** базовый уровень награды (например, среднее по группе); вычитается из $r$, чтобы снизить шум градиента без смещения среднего.
> - **`pass@N`:** вероятность, что хотя бы *одна* из $N$ независимых попыток пройдёт проверку (тест).
> - **`CoT` (*Chain-of-Thought*):** пошаговое рассуждение вслух (обычно внутри `<think>...</think>`) перед финальным ответом.
> - **`BOS` / `EOS`:** спецтокены начала (*Beginning Of Sequence*) и конца (*End Of Sequence*) текста.

---

## RLHF (PPO) против DPO: выравнивание под предпочтения людей

В классическом **InstructGPT / RLHF** ([arXiv:2203.02155](https://arxiv.org/abs/2203.02155)) для субъективных задач («объясни проще», «не груби») нет автотеста. Поэтому из парных оценок людей $(x, y_w \succ y_l)$ (`chosen` лучше `rejected`) учат *прокси-награду* — **Reward Model** $r_\phi(x, y)$:

$$\mathcal{L}_{\text{RM}}(\phi) = -\mathbb{E}_{(x, y_w, y_l)} \left[\log \sigma\!\left(r_\phi(x, y_w) - r_\phi(x, y_l)\right)\right].$$

Далее политику оптимизируют через **PPO** ([arXiv:1707.06347](https://arxiv.org/abs/1707.06347)) с KL-штрафом за уход от $\pi_{\text{ref}}$:

$$\max_\theta \; \mathbb{E}_{x \sim \mathcal{D},\, y \sim \pi_\theta} \Big[ r_\phi(x, y) - \beta \, D_{\text{KL}}\!\left(\pi_\theta(y \mid x) \,\|\, \pi_{\text{ref}}(y \mid x)\right) \Big].$$

**Почему RLHF хрупок (*reward hacking*, закон Гудхарта):** прокси-модель $r_\phi$ несовершенна. На большом KL-отклонении политика находит «лазейки» (длиннословие, поддакивание — *sycophancy*, шаблонные фразы): оценка $r_\phi$ растёт, а реальное качество у людей падает. Плюс PPO требует держать в VRAM **четыре модели** (`policy`, `ref`, `RM`, `critic`).

**DPO (*Direct Preference Optimization*, [arXiv:2305.18290](https://arxiv.org/abs/2305.18290))** алгебраически выражает награду через отношение $\beta \log \frac{\pi_\theta}{\pi_{\text{ref}}}$ и **выкидывает Reward Model, critic и онлайн-генерацию**, сводя обучение к оффлайн-функции потерь:

$$\mathcal{L}_{\text{DPO}}(\theta) = -\mathbb{E}_{(x, y_w, y_l)} \left[ \log \sigma\!\left( \beta \log \frac{\pi_\theta(y_w \mid x)}{\pi_{\text{ref}}(y_w \mid x)} - \beta \log \frac{\pi_\theta(y_l \mid x)}{\pi_{\text{ref}}(y_l \mid x)} \right) \right].$$

| Критерий | RLHF (PPO + RM) | DPO | RLVR (GRPO) |
| :--- | :--- | :--- | :--- |
| **Сигнал** | Нейросеть $r_\phi$ (прокси) | Оффлайн-пары $(y_w, y_l)$ | Детерминированный верификатор (тесты, SQL) |
| **Моделей в VRAM** | 4 (policy, ref, RM, critic) | 2 (policy, ref) | 1–2 (policy, опц. ref) |
| **Сложность** | Высокая, хрупкий тюнинг | Низкая (почти как SFT) | Средняя; нет RM-хакинга |
| **Свежесть данных** | `on-policy` | `off-policy` (фиксированы) | `on-policy` / управляемый `off-policy` |
| **Риск хакинга** | Высокий (overoptimization) | Просадка вероятностей обеих веток | Низкий (только дыры в самих тестах) |

Главный минус DPO — оффлайн-природа: модель не пробует новые стратегии сама. Там, где результат можно *проверить кодом*, победил **RLVR**.

---

## RLVR и GRPO: эпоха DeepSeek-R1 и разбор вариантов (2025–2026)

Если у задачи есть объективный оракул (символьная математика, unit-тесты в песочнице, компилятор Lean, совпадение вывода SQL), **Reward Model не нужна** — используем бинарную награду $r(y \mid x) \in \{0, 1\}$. Это **RLVR** (*Reinforcement Learning from Verifiable Rewards*).

### Как GRPO убирает Critic Model

Базовый градиент политики (REINFORCE):

$$\nabla_\theta J_\theta = \mathbb{E}_{x \sim \rho,\, y \sim \pi_\theta}\big[(r(y \mid x) - b(x)) \nabla_\theta \log \pi_\theta(y \mid x)\big]$$

В PPO роль `baseline` $b(x)$ играла отдельная `critic`-модель размером с саму LLM. **GRPO** (*Group Relative Policy Optimization*, DeepSeekMath [arXiv:2402.03300](https://arxiv.org/abs/2402.03300) и DeepSeek-R1 [arXiv:2501.12948](https://arxiv.org/abs/2501.12948)) заменяет её **средним по группе**: на один промпт генерируем $G$ ответов (напр. `8–64`) и считаем преимущество (*advantage*):

$$\mu_i = \frac{1}{G}\sum_{j=1}^G r^{(i,j)}, \qquad \text{std}_i = \sqrt{\frac{1}{G}\sum_{j=1}^G (r^{(i,j)} - \mu_i)^2}, \qquad A^{(i,j)} = \frac{r^{(i,j)} - \mu_i}{\text{std}_i + \epsilon}.$$

Целевая функция on-policy GRPO:

$$J^{\text{GRPO}}_\theta = \frac{1}{BG}\sum_{i=1}^B\sum_{j=1}^G \frac{1}{|y^{(i,j)}|} \sum_{t=1}^{|y^{(i,j)}|} A^{(i,j)} \log \pi_\theta\!\left(y_t^{(i,j)} \mid x^{(i)}, y_{<t}^{(i,j)}\right).$$

**Эффект DeepSeek-R1-Zero («Aha moment»):** без SFT на цепочках рассуждений модель сама выучила длинный `<think>`, самопроверку и возврат назад (*backtracking*). В продакшне к этому добавили короткий SFT cold-start до RL и финальную RLHF-полировку после.

### Ловушки ванильного GRPO и эволюция: Dr. GRPO, MaxRL, CISPO, GSPO

По CS336 Spring 2026 (`assignment5_alignment.pdf`):

#### 1. Length Bias → Dr. GRPO ([arXiv:2503.20783](https://arxiv.org/abs/2503.20783))
Деление на длину $|y^{(i,j)}|$ внутри каждого ответа создаёт перекошенный стимул. Сравним на числах (пусть $A = +1$ для верного ответа, $A = -1$ для неверного, константа Dr. GRPO $L_{\max} = 100$):

| Тип ответа | Короткий (`10` ток.) — GRPO | Длинный (`100` ток.) — GRPO | Dr. GRPO (`10` и `100` ток.) | Вывод |
| :--- | :---: | :---: | :---: | :--- |
| **Верный ($A = +1$)** | **`+0.10` / токен** | `+0.01` / токен | **`+0.01` / токен** | GRPO подталкивает верные ответы к краткости. |
| **Неверный ($A = -1$)** | `-0.10` / токен | **`-0.01` / токен** | **`-0.01` / токен** | **GRPO поощряет «воду» в неверных ответах** |

**Dr. GRPO** убирает деление на $|y|$ (делит на глобальную константу $Z = B \cdot G \cdot L_{\max}$) и убирает деление на $\text{std}_i$, возвращая несмещённый градиент.

#### 2. Акцент на сложные задачи → MaxRL ([arXiv:2602.02710](https://arxiv.org/abs/2602.02710))
Делит `advantage` на среднее по группе $\mu_i$ — **строго в предположении бинарной награды $r \in \{0, 1\}$**. Тогда $\mu_i = p(x)$ (доля успехов на задаче), и при $r = 1$ формула $A = (1 - p)/p$ даёт на трудной задаче ($p = 0.1$) преимущество $A = 9.0$ против $A \approx 0.11$ на лёгкой ($p = 0.9$) — усиление в **81×** (и в **9×** относительно средней задачи с $p = 0.5$). *(Для произвольных вещественных или отрицательных наград делить на $\mu_i$ нельзя.)*

#### 3. Быстрый бейзлайн → RFT (*Rejection Fine-Tuning*)
Выбрасываем все неверные ответы ($r = 0$) и делаем обычный SFT по верным rollouts. Нет отрицательного сигнала, но очень дёшево и стабильно.

#### 4. Off-policy ускорение: Clipping vs CISPO vs GSPO
Чтобы не тратить GPU только на инференс, на одном батче rollouts от старой политики $\pi_0$ делают несколько шагов обновления $\pi_\theta$, взвешивая токены отношением $w_t = \frac{\pi_\theta(y_t)}{\pi_0(y_t)}$:

| Вариант | Baseline | Нормализация $A$ | Агрегация по длине | Importance Weighting |
| :--- | :---: | :---: | :---: | :--- |
| **GRPO (classic)** | $\mu_i$ | $/ \text{std}_i$ | $/ \lvert y^{(i,j)}\rvert$ (**bias**) | token-level clip ($\varepsilon=0.2$) |
| **Dr. GRPO** | $\mu_i$ | нет (`1`) | $/ Z$ (const, unbiased) | token / sequence |
| **RFT** | нет (`0`) | нет (`1`) | $/ Z$ (только $r=1$) | нет (off-policy SFT) |
| **MaxRL** | $\mu_i$ | $/ \mu_i$ (для $r\in\{0,1\}$) | $/ Z$ | — |
| **CISPO** ([arXiv:2506.13585](https://arxiv.org/abs/2506.13585)) | $\mu_i$ | $/ \text{std}_i$ | $/ \lvert y\rvert$ или $/ Z$ | $\min(w_t, 1+\varepsilon)$ в градиенте (не обнуляет редкие токены) |
| **GSPO** ([arXiv:2507.18071](https://arxiv.org/abs/2507.18071)) | $\mu_i$ | $/ \text{std}_i$ | в геом. среднем | seq geom-mean ($\varepsilon=3\text{e-}4$) |

> [!WARNING]
> **Группы с нулевой дисперсией:** если все $G$ ответов верны ($\mu_i = 1$) или все неверны ($\mu_i = 0$), то $A^{(i,j)} = 0$ — **группа сжигает GPU впустую**. Балансируйте сложность датасета (*curriculum*) и отбрасывайте zero-advantage группы до `forward/backward`.

---

## Test-Time Compute Scaling: думать дольше или параллельно

Вторая ось качества после размера модели — **вычисления во время инференса (`test-time compute`)**:

1. **Последовательное (Sequential / `<think>`):** одна длинная цепочка рассуждений с самопроверкой. Управляется через **`reasoning_effort`** (`low`/`medium`/`high`) — при обучении это штраф за длину $\lambda$, ступенчатые награды в духе Kimi (`+1` верно, `0` неверно, `-1` превышен бюджет) или multi-teacher distillation.
2. **Параллельное (Parallel / Repeated Sampling):** запускаем $N$ попыток с $\tau > 0$ (с **Copy-on-Write** префиксом из PagedAttention, Глава 05):
   - **Best-of-$N$ (с верификатором):** в *Large Language Monkeys* ([arXiv:2407.21787](https://arxiv.org/abs/2407.21787)) `pass@N` продолжает расти до $N = 100\text{–}1000$. При наличии дешёвого автотеста (компилятор, pytest, EXPLAIN SQL) **Best-of-$N$ на быстрой модели часто бьёт дорогой CoT и по точности, и по latency.**
   - **Self-Consistency / Majority Vote (без верификатора):** ([arXiv:2203.11171](https://arxiv.org/abs/2203.11171)) берём самый частый ответ из $N$ прогонов (для классификации, экстракции, численных ответов).

```mermaid
flowchart TD
    Q["Входной запрос"] --> Need{"Нужно глубокое рассуждение?"}
    Need -->|"Нет (CRUD, классификация, экстракция)"| Fast["Быстрая non-reasoning модель (low TTFT)"]
    Need -->|"Да"| Ver{"Есть дешёвый верификатор (тесты / SQL / AST)?"}
    Ver -->|"Да"| Par["Parallel Best-of-N (n=4..16, CoW prefix) + тесты"]
    Ver -->|"Нет"| Kind{"Короткий дискретный ответ или открытый план?"}
    Kind -->|"Дискретный (выбор, число)"| SC["Self-Consistency (Majority Vote по N сэмплам)"]
    Kind -->|"Открытый / многошаговый"| Seq["Sequential Reasoning (reasoning_effort=medium/high)"]
    Par -->|"Все N провалили тесты"| Seq
```

> [!TIP]
> **Избегайте глобального `reasoning_effort=high`:** на простых задачах reasoning-модели страдают **overthinking** (жгут 2 000 токенов размышлений там, где нужно 20, ломая TTFT и иногда *снижая* точность). Ставьте явный `max_reasoning_tokens` и роутите сложные кейсы каскадом.

---

## Реализация GRPO / Dr. GRPO / GSPO и распределённый rollout-цикл

### 1. Ядро GRPO / Dr. GRPO / MaxRL / GSPO на PyTorch (по мотивам CS336 Assignment 5)

```python
import torch
from typing import Literal

def compute_group_advantages(
    raw_rewards: torch.Tensor,  # shape: (B * G,)
    group_size: int,
    variant: Literal["grpo", "dr_grpo", "maxrl", "rft"] = "dr_grpo",
    eps: float = 1e-6,
) -> torch.Tensor:
    if group_size < 2 and variant in ("grpo", "dr_grpo", "maxrl"):
        raise ValueError("group_size must be >= 2 (otherwise std is NaN/0 and mean==reward)")
    groups = raw_rewards.view(-1, group_size)  # (B, G)
    if variant == "rft":
        # Только положительные примеры (SFT по верным rollouts)
        return (groups > 0).float().view(-1)

    mean = groups.mean(dim=1, keepdim=True)
    centered = groups - mean
    if variant == "grpo":
        # unbiased=False защищает от NaN и совпадает с формулой 1/G выше
        std = groups.std(dim=1, keepdim=True, unbiased=False)
        return (centered / (std + eps)).view(-1)
    if variant == "dr_grpo":
        # Без деления на std — несмещённая оценка ожидаемой награды
        return centered.view(-1)
    if variant == "maxrl":
        # Предполагается r in {0, 1}; для вещественных/отрицательных r нужен другой скейлинг
        return (centered / (mean + eps)).view(-1)
    raise ValueError(f"Unknown variant: {variant}")


def compute_pg_loss(
    policy_log_probs: torch.Tensor,     # (N, T)
    advantages: torch.Tensor,           # (N,)
    response_mask: torch.Tensor,        # (N, T) -> 1 на токенах ответа, 0 на prompt/pad
    old_log_probs: torch.Tensor | None = None,
    mode: Literal["on_policy", "grpo_clip", "gspo"] = "on_policy",
    clip_eps: float = 0.2,              # Для GSPO обычно 3e-4
    norm_const: float | None = None,    # Z = B * G * L_max для Dr. GRPO
) -> torch.Tensor:
    adv = advantages.unsqueeze(1)       # (N, 1)

    if mode == "on_policy":
        per_tok = -adv * policy_log_probs
    elif mode == "grpo_clip":
        assert old_log_probs is not None
        ratio = torch.exp(policy_log_probs - old_log_probs)
        clipped = torch.clamp(ratio, 1.0 - clip_eps, 1.0 + clip_eps)
        per_tok = -torch.minimum(ratio * adv, clipped * adv)
    elif mode == "gspo":
        assert old_log_probs is not None
        # Численно устойчивое среднее геометрическое: exp(mean(log_ratio))
        lens = response_mask.sum(dim=1).clamp(min=1.0)
        seq_log_ratio = ((policy_log_probs - old_log_probs) * response_mask).sum(dim=1) / lens
        seq_ratio = torch.exp(seq_log_ratio)
        clipped = torch.clamp(seq_ratio, 1.0 - clip_eps, 1.0 + clip_eps)
        seq_loss = -torch.minimum(seq_ratio * advantages, clipped * advantages)
        return seq_loss.mean()
    else:
        raise ValueError(f"Unknown mode: {mode}")

    masked = per_tok * response_mask
    if norm_const is not None:
        # Dr. GRPO: деление на константу убирает length bias
        return masked.sum() / norm_const
    # Классический GRPO: сначала среднее по длине ответа, затем по батчу
    seq_lens = response_mask.sum(dim=1).clamp(min=1.0)
    return (masked.sum(dim=1) / seq_lens).mean()
```

### 2. Распределённый цикл RLVR

В продакшне и в CS336 Assignment 5 генерация и обучение **разнесены на разные GPU**: Trainer (`PyTorch / FSDP`) считает градиенты, `vLLM` генерирует `B × G` ответов (напр. `32 промпта × 8 ответов`, `temp=1.0`, `stop=["</answer>"]`), после шага веса летят по `NCCL`, а KV-кэши сбрасываются.

```mermaid
flowchart TD
    subgraph GEN["Rollout-контур"]
        direction LR
        DB["Пул задач (prompts + unit tests)"] --> VLLM["vLLM Server (GPU 1..N)"]
        VLLM -->|"B x G ответов"| GR["Verifier / Sandbox (pytest, SQL)"]
    end
    subgraph TRN["Training-контур"]
        direction LR
        TR["Policy Trainer (PyTorch/FSDP, GPU 0)"]
    end
    GR -->|"r in {0,1} (фильтр std=0)"| TR
    TR -->|"NCCL weight sync + reset KV cache"| VLLM
```

---

## Мост к мультимодальности: как картинки, видео и аудио попадают в LLM

Главный вывод CS336 `lecture_17.py`: **трансформер ест только последовательность токенов.** Значит, задача сводится к кодированию картинки или кадра видео в векторы — и к контролю стоимости этих токенов.

```mermaid
flowchart TD
    subgraph CONT["Склеенный VLM (LLaVA / Qwen-VL): непрерывные признаки"]
        direction LR
        I1["Image / Frame"] --> VIT["ViT patches (напр. 14x14)"] --> PR["MLP Projector"] --> LLM1["LLM tokens"]
    end
    subgraph DISC["Единая модель (Chameleon): дискретные токены"]
        direction LR
        I2["Image"] --> VQ["VQ-VAE (512x512 -> 1024 tok)"] --> LLM2["Unified LLM (чтение + генерация)"]
    end
```

### Ключевые архитектурные семейства

- **Контрастивные энкодеры (`CLIP` / `SigLIP`):** **CLIP** ([arXiv:2103.00020](https://arxiv.org/abs/2103.00020)) выравнивает картинки (`ViT-L/14@336px`) и подписи через `softmax` по батчу 32K. **SigLIP** ([arXiv:2303.15343](https://arxiv.org/abs/2303.15343)) заменяет его независимой сигмоидой — не зависит от размера батча (5 дней на 32 TPUv4 вместо 10 дней на 256 TPUv3).
- **LLaVA / OneVision** ([arXiv:2304.08485](https://arxiv.org/abs/2304.08485)): `CLIP/SigLIP → MLP Projector → LLM`; мелкий текст (OCR) спасает **AnyRes** (нарезка на сетку тайлов).
- **Qwen2-VL / Qwen3-VL** ([arXiv:2409.12191](https://arxiv.org/abs/2409.12191), [arXiv:2511.21631](https://arxiv.org/abs/2511.21631)): динамическое разрешение (2×2 патча сжимаются до 66 токенов), **MRoPE** (позиции по времени, ширине и высоте `[t w h...]`), временные метки для видео и **DeepStack**.
- **Chameleon** ([arXiv:2405.09818](https://arxiv.org/abs/2405.09818)): **VQ-VAE** переводит картинку `512×512` в `1024` дискретных токена (словарь `8192`). Единая модель умеет и *читать*, и *рисовать*, но хуже читает мелкий текст и требует `QK-norm` и `z-loss`.

### Цена мультимодального payload в продакшне

| Тип payload | Типичная цена в токенах | Инженерное следствие |
| :--- | :---: | :--- |
| Скриншот / UI-страница (OCR) | ~700 – 2 500 токенов | Ресайзите до разумного DPI на клиенте; для PDF берите текстовый слой + OCR таблиц |
| 10-страничный скан договора | ~10 000 – 25 000 токенов | Скачок **TTFT** и **KV-кэша** (Глава 05) + доп. latency энкодера |
| Видео 1 минута @ 2 FPS | до ~16 384 токенов (кап Qwen2-VL) | Не шлите 30 FPS; сэмплируйте редкие кадры или смены сцен |

> [!NOTE]
> Изображения ломают бюджет не *ценой за пиксель*, а **невидимым раздуванием input/prefill токенов**. Логируйте текстовую и визуальную части `usage.prompt_tokens` отдельно и ставьте жёсткий cap (`detail: low/high` или `max_pixels`).

---

## Пять режимов отказа в SFT и RLVR

- **Reward hacking в RLVR всё ещё возможен:** если грейдер ищет `regex` первого числа или гоняет слабые тесты, модель научится хардкодить ответ или писать `return True`. Держите приватный held-out набор тестов.
- **Высокая дисперсия RL:** в CS336 Assignment 5 требуют минимум **4 random seeds** с доверительными интервалами — по одному удачному прогону выводов не делают.
- **Схлопывание энтропии (*Entropy Collapse*):** большой LR или жёсткий клиппинг за пару десятков шагов загоняют модель в один шаблонный стиль без исследования. Логируйте *per-token entropy* и *clip fraction*.
- **Рассинхрон `log_probs` между vLLM и PyTorch:** разные CUDA-ядра дают расхождение, поэтому в Assignment 5 `old_log_probs` пересчитывают единым forward-проходом на training-модели.
- **Catastrophic forgetting в SFT:** узкий датасет без подмешивания общих примеров ломает базовые инструкции и вызов tools.

---

## Справочник выбора пост-тренинга и test-time compute

| Сценарий / симптом | Метод / параметр | Что проверять |
| :--- | :--- | :--- |
| Модель путает роли, `tool_calls` или обрывает ответ | **SFT** с `response_mask` и точным chat template | Совпадение `BOS`/`EOS` и переводов строк между train и vLLM |
| Нужно улучшить тон, стиль, безопасность (нет автотеста) | **DPO** (оффлайн) или **RLHF** | Риск *sycophancy* / reward hacking на большом KL |
| Есть детерминированный оракул (pytest, SQL, математика) | **RLVR**: **Dr. GRPO** (или **RFT** как старт), **GSPO/CISPO** для off-policy | Отбрасывайте группы с `std = 0`; держите held-out тесты; ≥ 4 seeds |
| Модель «льёт воду» при неверных ответах в GRPO | Перейти с деления на $\lvert y\rvert$ к константе `Z` (**Dr. GRPO**) | Динамика средней длины верных vs неверных ответов |
| Задача простая, а `reasoning` жжёт 2 000 токенов | Ограничить `reasoning_effort` / `max_reasoning_tokens` | Рост `TTFT` без прироста точности (*overthinking*) |
| Нужен максимум точности на коде/SQL при жёстком SLO | **Parallel Best-of-$N$** (`n=4..16`, CoW prefix) + тесты | Переход к `sequential <think>` только если все `N` попыток упали |
| Счёт за мультимодальный API резко вырос | Логируйте текстовую и визуальную части `prompt_tokens` отдельно | Поставьте `detail: low/high` или `max_pixels`; для видео не шлите 30 FPS |

**Граница RLVR:** не запускайте RLVR там, где награда субъективна или грейдер легко обманывается слабыми regex/тестами — модель оптимизирует лазейку, а не качество продукта.

---

## Первоисточники и что почитать дальше

- Stanford CS336 (Spring 2026), Lectures 15–17 (Post-training, RLVR, Multimodal Models) и [Assignment 5: Reasoning RL](https://github.com/stanford-cs336/assignment5-alignment).
- [InstructGPT: Training LMs to Follow Instructions with Human Feedback — Ouyang et al., 2022 (arXiv:2203.02155)](https://arxiv.org/abs/2203.02155)
- [PPO — Schulman et al., 2017 (arXiv:1707.06347)](https://arxiv.org/abs/1707.06347) и [RLHF Book — Nathan Lambert](https://rlhfbook.com/)
- [DPO — Rafailov et al., 2023 (arXiv:2305.18290)](https://arxiv.org/abs/2305.18290)
- [DeepSeekMath (GRPO) — Shao et al., 2024 (arXiv:2402.03300)](https://arxiv.org/abs/2402.03300) и [DeepSeek-R1 — DeepSeek-AI, 2025 (arXiv:2501.12948)](https://arxiv.org/abs/2501.12948)
- [Dr. GRPO: Understanding R1-Zero-Like Training — Liu et al., 2025 (arXiv:2503.20783)](https://arxiv.org/abs/2503.20783)
- [GSPO: Group Sequence Policy Optimization — Zheng et al., 2025 (arXiv:2507.18071)](https://arxiv.org/abs/2507.18071) и [CISPO / MiniMax-M1 (arXiv:2506.13585)](https://arxiv.org/abs/2506.13585)
- [MaxRL: Maximum Likelihood Reinforcement Learning — Tajwar et al., 2026 (arXiv:2602.02710)](https://arxiv.org/abs/2602.02710)
- [Large Language Monkeys (Repeated Sampling) — Brown et al., 2024 (arXiv:2407.21787)](https://arxiv.org/abs/2407.21787) и [Self-Consistency — Wang et al., 2022 (arXiv:2203.11171)](https://arxiv.org/abs/2203.11171)
- [CLIP (arXiv:2103.00020)](https://arxiv.org/abs/2103.00020), [SigLIP (arXiv:2303.15343)](https://arxiv.org/abs/2303.15343), [Qwen2-VL (arXiv:2409.12191)](https://arxiv.org/abs/2409.12191), [Qwen3-VL (arXiv:2511.21631)](https://arxiv.org/abs/2511.21631), [Chameleon (arXiv:2405.09818)](https://arxiv.org/abs/2405.09818)
