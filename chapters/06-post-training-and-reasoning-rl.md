# Глава 06. Пост-тренинг, RLVR и reasoning-модели

*Как из «автодополнялки интернета» получают надёжного ассистента и агента: SFT, RLHF/DPO, революция верифицируемых наград (GRPO, Dr. GRPO, GSPO), экономика test-time compute и мост к мультимодальности.*

**Источники:** CS336 `lecture_15.pdf` (Mid/Post-training: SFT, RLHF, PPO, DPO), CS336 `lecture_16.pdf` (RLVR, GRPO, DeepSeek-R1), CS336 `cs336_spring2026_assignment5_alignment.pdf` (OLMo-2, RFT, Dr. GRPO, MaxRL, CISPO, GSPO), CS336 `lecture_17.py` (Multimodal Models: CLIP/SigLIP, LLaVA, Qwen-VL, Chameleon), CS329Z `lecture02.pdf` (Reasoning Effort, Repeated Sampling, Self-Consistency).

---

## Зачем это бэкенд-инженеру

Бэкенд-инженер редко обучает 70B-модель с нуля, но почти неизбежно сталкивается с тремя прикладными вопросами пост-тренинга:

1. **Почему «голая» base-модель непригодна в проде и зачем нужен fine-tuning.** Пост-тренинг — это разница между необработанным компилятором и фреймворком с чётким API-контрактом (`messages` + `tool_calls`).
2. **Когда платить за reasoning-модель (`o3`, `DeepSeek-R1`, `Claude Thinking`, `reasoning_effort=high`), а когда — за обычную или параллельное сэмплирование.** Если обычный запрос стоит 100–500 выходных токенов, то длинный CoT-след в `<think>...</think>` легко раздувает счёт в 10–50 раз и ломает TTFT/E2E SLO.
3. **Как дообучать собственные специализированные модели (small LMs, роутеры, кодовые агенты).** В 2025–2026 годах **SFT + RLVR (GRPO)** на задачах с автопроверяемым результатом (SQL-запросы, unit-тесты, JSON-схемы, парсинг) стали рабочим инструментом команд масштаба обычного продуктового отдела — достаточно нескольких GPU и сервера vLLM.

С точки зрения бэкенд-аналогий:
- **Pretraining** — загрузка огромного грязного дампа данных без индексов. Цель — **coverage** (охват знаний).
- **Mid-training** — ETL и переиндексация под нужный профиль нагрузки (код, математика, длинный контекст).
- **Post-training (SFT + RL)** — настройка схемы API, бизнес-инвариантов и оптимизация конкретной целевой метрики (**precision** вместо coverage).
- **Test-time compute** — перенос части вычислений из «заранее выученных весов» в динамический планировщик запросов во время рантайма.

---

## Трёхэтапный пайплайн: от base-модели к reasoning-ассистенту

После претрейна GPT-3 или `OLMo-2` просто продолжает текст в стиле документа, на который похож промпт. На вопрос *«Как отсортировать массив на Python?»* base-модель легко ответит вторым вопросом в духе StackOverflow или рекламной вставкой. Чтобы превратить её в полезного ассистента, современный стек проходит три стадии (хороший открытый пример из CS336 Assignment 5 — `OLMo-2-0425-1B`):

1. **Pretraining:** триллионы токенов широкого веб-корпуса (`OLMo-mix-1124`, преимущественно `DCLM-Baseline`). Функция потерь — кросс-энтропия на следующий токен: $\mathcal{L}_{\text{CE}} = -\mathbb{E}_{x \sim \mathcal{D}}[\log \pi_\theta(x)]$.
2. **Mid-training (annealing / stage-2):** более узкая и качественная смесь (`Dolmino-mix-1124`: ~50% веб-текста + ~50% инструкций, математики, кода, STEM-статей и википедии), снижение learning rate, растягивание окна контекста (например, 8K → 32K → 256K).
3. **Post-training:**
   - **SFT (Supervised Fine-Tuning)** — обучение формату диалога, tool calling и стилю ответа.
   - **RLHF / DPO** — выравнивание (alignment) под предпочтения человека (полезность, краткость, безопасность).
   - **RLVR (RL with Verifiable Rewards)** — прямое оптимизирование объективной точности на задачах с автопроверкой (unit-тесты, математический грейдер, компилятор).

```mermaid
flowchart LR
    PT["1. Pretrain (T токенов веба, coverage)"] --> MT["2. Mid-training (код, STEM, long ctx)"]
    MT --> SFT["3. SFT (chat template, tool format)"]
    SFT --> RLHF["4a. RLHF / DPO (предпочтения людей)"]
    SFT --> RLVR["4b. RLVR / GRPO (тесты, математика, код)"]
    RLHF --> PROD["Production Model / Agent"]
    RLVR --> PROD
```

---

## SFT: формат, шаблоны диалога и why RL beats SFT on capability

**Supervised Fine-Tuning (SFT)** минимизирует ту же самую кросс-энтропию, что и претрейн, но *только* по токенам ответа ассистента.

Три инженерных нюанса SFT, на которых чаще всего горят команды:

1. **Chat Templates и спецтокены.** Диалог сериализуется в плоскую последовательность с жёсткими разделителями ролей (`<|im_start|>user...<|im_end|>`, `<think>...</think>`, `<answer>...</answer>`). Ошибка хотя бы в одном переводе строки или лишнем BOS-токене между train и inference (vLLM) молча роняет качество на десятки процентов.
2. **Response Masking (`response_mask`).** Вычислять loss по токенам промпта пользователя и системного промпта — грубая ошибка: модель будет тратить градиенты на запоминание входных вопросов. На практике формируется булева маска, смещённая вместе с `labels`, равная `True` только на токенах ответа и `EOS`.
3. **Sequence Packing.** Диалоги имеют сильно разную длину (от 50 до 8000 токенов). Padding до максимума сжигает до 70% FLOPs. Packing склеивает несколько диалогов в один тензор фиксированной длины, передавая блочно-диагональную attention-маску (или position IDs в FlashAttention varlen), чтобы ответы не «подглядывали» в соседние диалоги в том же батче.

**Фундаментальный предел SFT:** в SFT мы всегда имитируем чужие эталонные ответы (*imitation learning*). Это великолепно учит **формату, стилю, протоколу tool calling** и задаёт правильное начальное распределение (cold start). Но SFT не позволяет модели выйти за пределы демонстраций и учится плохо на ошибках: модель штрафуется одинаково за опечатку и за фатальный логический сбой. **RL, наоборот, сэмплирует траектории от самой модели** ($\mathbb{E}_{y \sim \pi_\theta}[r(y \mid x)]$) и напрямую максимизирует долю верных решений.

---

## RLHF (PPO) vs DPO: выравнивание под человеческие предпочтения

В классической схеме **InstructGPT / RLHF** ([arXiv:2203.02155](https://arxiv.org/abs/2203.02155)) для субъективных запросов («объясни проще», «не пиши токсично») нет программного грейдера. Поэтому строят *прокси-награду* из парных оценок людей $(x, y_w \succ y_l)$, где $y_w$ (chosen) предпочтительнее $y_l$ (rejected).

### Bradley-Terry Reward Model и PPO

1. **Обучение Reward Model (RM)** $r_\phi(x, y)$ по модели Брэдли–Терри:
$$\mathcal{L}_{\text{RM}}(\phi) = -\mathbb{E}_{(x, y_w, y_l)} \left[\log \sigma\!\left(r_\phi(x, y_w) - r_\phi(x, y_l)\right)\right].$$
2. **Онлайн-оптимизация политики через PPO** ([arXiv:1707.06347](https://arxiv.org/abs/1707.06347)) с жёстким штрафом за отклонение (KL-divergence) от замороженной SFT-модели $\pi_{\text{ref}}$:
$$\max_\theta \; \mathbb{E}_{x \sim \mathcal{D},\, y \sim \pi_\theta} \Big[ r_\phi(x, y) - \beta \, D_{\text{KL}}\!\left(\pi_\theta(y \mid x) \,\|\, \pi_{\text{ref}}(y \mid x)\right) \Big].$$

**Почему RLHF плохо масштабируется (закон Гудхарта / reward hacking):** как показано в CS336 Lecture 16, прокси-награда $r_\phi$ — несовершенная аппроксимация предпочтений человека. Пока KL-расстояние от $\pi_{\text{ref}}$ невелико, истинное качество растёт вместе с прокси-оценкой. Но при дальнейшем обучении политика находит «дыры» в Reward Model: прокси-score продолжает расти до небес, а реальный win-rate у людей падает (модель учится писать бесконечно многословно, поддакивать пользователю — *sycophancy* — или вставлять шаблонные фразы-триггеры). К тому же PPO требует держать в VRAM **четыре модели одновременно**: policy, reference, reward model и critic/value network!

### DPO: обходимся без отдельной Reward Model и RL-цикла

**Direct Preference Optimization (DPO)** ([arXiv:2305.18290](https://arxiv.org/abs/2305.18290)) доказывает, что замкнутое решение задачи RLHF с KL-регуляризацией выражает оптимальную награду напрямую через отношение вероятностей новой и референсной политик:
$$r^*(x, y) = \beta \log \frac{\pi_\theta(y \mid x)}{\pi_{\text{ref}}(y \mid x)} + \text{const}(x).$$

Подставив это в loss Брэдли–Терри, мы полностью **убираем Reward Model, critic и онлайн-генерацию** — остаётся чистая дифференцируемая функция потерь на оффлайн-датасете пар:
$$\mathcal{L}_{\text{DPO}}(\theta) = -\mathbb{E}_{(x, y_w, y_l)} \left[ \log \sigma\!\left( \beta \log \frac{\pi_\theta(y_w \mid x)}{\pi_{\text{ref}}(y_w \mid x)} - \beta \log \frac{\pi_\theta(y_l \mid x)}{\pi_{\text{ref}}(y_l \mid x)} \right) \right].$$

| Критерий | RLHF (PPO + RM) | DPO | RLVR (GRPO) |
| :--- | :--- | :--- | :--- |
| **Источник сигнала** | Нейросеть $r_\phi$ (прокси) | Оффлайн-пары $(y_w, y_l)$ | Детерминированный верификатор (тесты, ответ) |
| **Моделей в памяти** | 4 (policy, ref, RM, critic) | 2 (policy, ref) | 1–2 (policy, опционально ref) |
| **Устойчивость и сложность** | Тяжёлая, хрупкий tuning | Простая, почти как SFT | Средняя; высокая дисперсия, но нет RM-хакинга |
| **Свежесть данных** | On-policy (исследование) | Off-policy (фиксированный датасет) | On-policy / контролируемый off-policy |
| **Риск reward hacking** | Высокий (overoptimization) | Вырождение вероятностей обоих ответов | Минимальный (только дыры в самих тестах/парсере) |

**Ограничение DPO:** из-за того, что данные оффлайн, модель не может активно исследовать новые стратегии и получать обратную связь на собственные ошибки (distribution shift). Для задач, где качество можно *проверить программно*, на первый план вышел RLVR.

---

## RLVR и GRPO: эпоха DeepSeek-R1 и точный разбор вариантов (2025–2026)

В доменах, где существует объективный оракул — математика (символьная проверка `\boxed{}`), код (unit-тесты в песочнице), доказательство теорем (Lean), SQL (совпадение результирующей таблицы) — нам **не нужна нейросетевая Reward Model**. Мы оптимизируем ровно то, что хотим: бинарную награду $r(y \mid x) \in \{0, 1\}$. Это называется **RLVR (Reinforcement Learning from Verifiable Rewards)**.

### Как работает GRPO (и почему он выкинул Critic Model)

Базовый градиент политики (REINFORCE) максимизирует ожидаемую награду $J_\theta = \mathbb{E}_{x \sim \rho}\,\mathbb{E}_{y \sim \pi_\theta(y \mid x)}[r(y \mid x)]$ с помощью log-derivative trick:
$$\nabla_\theta J_\theta = \mathbb{E}_{x \sim \rho,\, y \sim \pi_\theta}\big[(r(y \mid x) - b(x)) \nabla_\theta \log \pi_\theta(y \mid x)\big],$$
где baseline $b(x)$ не смещает матожидание, но резко снижает дисперсию.

В PPO в роли $b(x)$ выступала целая **отдельная critic-модель** размером с саму LLM (удваивая расходы VRAM). **GRPO (Group Relative Policy Optimization)** из DeepSeekMath ([arXiv:2402.03300](https://arxiv.org/abs/2402.03300)) и DeepSeek-R1 ([arXiv:2501.12948](https://arxiv.org/abs/2501.12948)) заменяет critic простейшей статистикой: на каждый промпт $x^{(i)}$ мы генерируем **группу из $G$ ответов** $\{y^{(i,1)}, \dots, y^{(i,G)}\}$ (например, $G = 8\text{–}64$), считаем награды и используем среднее по группе как baseline:
$$\mu_i = \frac{1}{G}\sum_{j=1}^G r^{(i,j)}, \qquad \text{std}_i = \sqrt{\frac{1}{G}\sum_{j=1}^G (r^{(i,j)} - \mu_i)^2}, \qquad A^{(i,j)} = \frac{r^{(i,j)} - \mu_i}{\text{std}_i + \epsilon}.$$

Целевая функция on-policy GRPO:
$$J^{\text{GRPO}}_\theta = \frac{1}{BG}\sum_{i=1}^B\sum_{j=1}^G \frac{1}{|y^{(i,j)}|} \sum_{t=1}^{|y^{(i,j)}|} A^{(i,j)} \log \pi_\theta\!\left(y_t^{(i,j)} \mid x^{(i)}, y_{<t}^{(i,j)}\right).$$

**Эффект DeepSeek-R1-Zero («Aha moment»):** когда DeepSeek запустили GRPO поверх сильной base-модели (без SFT на цепочках рассуждений!), модель *сама* научилась:
- удлинять `<think>`-след на сложных задачах;
- проверять промежуточные шаги (self-verification);
- возвращаться назад при обнаружении противоречия (backtracking: *«Wait, let me double-check that step...»*).

Важный нюанс: в продакшне чистый R1-Zero страдал смешением языков и плохой читаемостью, поэтому **DeepSeek-R1** добавил короткий SFT cold-start этап до RL и финальный RLHF-проход после.

### Критический разбор: Dr. GRPO, RFT, MaxRL и off-policy GSPO

Свежий материал CS336 Spring 2026 (`assignment5_alignment.pdf`) вскрывает две скрытые математические **ловушки** ванильного GRPO и показывает актуальную эволюцию алгоритмов:

1. **Смещение по длине (Length Bias) → Dr. GRPO** ([arXiv:2503.20783](https://arxiv.org/abs/2503.20783)): деление на $|y^{(i,j)}|$ внутри каждого ответа создаёт извращённый стимул! Для *правильных* ответов ($A > 0$) выгоднее отвечать короче (выше вес на токен). А для *неправильных* ($A < 0$) выгоднее **лить воду и писать как можно длиннее**, чтобы размазать штраф на тысячу токенов! Это напрямую провоцирует «раздувание» размышлений (overthinking). **Dr. GRPO** убирает деление на $|y|$ (делит весь батч на константу $Z = B \cdot G \cdot L_{\max}$) и убирает деление на $\text{std}_i$, возвращая несмещённый градиент.
2. **Взвешивание сложности задач → MaxRL** ([arXiv:2602.02710](https://arxiv.org/abs/2602.02710)): если нормализовать advantage на $\mu_i$ (среднюю награду по группе), то более сложные задачи (с малым $\mu_i$) автоматически получают больший градиентный вес, чем тривиальные.
3. **Упрощённый бейзлайн → RFT (Rejection Fine-Tuning / Expert Iteration):** выкидываем все неверные ответы ($\mathbb{1}\{r = 1\}$) и просто делаем SFT по правильным rollouts. Не использует отрицательный сигнал, но быстрый (не нужно прогонять `backward` по неверным ответам) и очень стабильный.
4. **Off-policy ускорение: PPO/GRPO clipping vs CISPO vs GSPO.** В on-policy режиме на один батч генерации делается ровно один шаг градиента — GPU тратят львиную долю времени на инференс. Если делать 32 минибатч-шага на одном батче rollouts, сэмплы становятся «устаревшими» (stale, $\pi_0 \ne \pi_\theta$). Нужна importance reweighting $\frac{\pi_\theta(y|x)}{\pi_0(y|x)}$:
   - **Token-level clipping (PPO/GRPO):** клипует отношение $w_t = \frac{\pi_\theta(y_t)}{\pi_0(y_t)}$ в $[1-\varepsilon, 1+\varepsilon]$ ($\varepsilon \approx 0.2$). Убирает экспоненциальный взрыв дисперсии, но вносит смещение по префиксу/суффиксу.
   - **CISPO** ([arXiv:2506.13585](https://arxiv.org/abs/2506.13585)): клипует только верхнюю границу $\min(w_t, 1+\varepsilon)$ прямо в градиенте, не зануляя градиент у важных редких токенов.
   - **GSPO (Group Sequence Policy Optimization)** ([arXiv:2507.18071](https://arxiv.org/abs/2507.18071)): возвращает честное **sequence-level** отношение, но гасит дисперсию через **среднее геометрическое** $s^{(i,j)} = \left(\prod_t \frac{\pi_\theta(y_t)}{\pi_0(y_t)}\right)^{1/|y|}$ с очень узким клипом ($\varepsilon \approx 3\times 10^{-4}$). На практике гораздо стабильнее для длинных CoT и MoE-моделей.

| Вариант | Baseline | Нормализация $A$ | Агрегация по длине | Importance Weighting |
| :--- | :---: | :---: | :---: | :--- |
| **GRPO (classic)** | $\mu_i$ | $/ \text{std}_i$ | $/ \lvert y^{(i,j)}\rvert$ (bias!) | token-level clip ($\varepsilon=0.2$) |
| **Dr. GRPO** | $\mu_i$ | нет ($1$) | $/ Z$ (const, unbiased) | token / sequence |
| **RFT** | нет ($0$) | нет ($1$) | $/ Z$ (только $r=1$) | нет (off-policy SFT) |
| **MaxRL** | $\mu_i$ | $/ \mu_i$ (акцент на hard) | $/ Z$ | — |
| **GSPO** | $\mu_i$ | $/ \text{std}_i$ | встроено в геом. среднее | seq geom-mean ($\varepsilon=3\text{e-}4$) |

> [!WARNING]
> **Опасность нулевой дисперсии группы:** в GRPO, если на слишком лёгкой задаче все $G$ ответов верны ($\mu_i = 1$) или на слишком трудной все неверны ($\mu_i = 0$), то $A^{(i,j)} = 0$ — **группа даёт нулевой градиент и зря сжигает GPU на генерации**. Обязательно фильтруйте/перебалансируйте датасет по сложности (curriculum) и **пропускайте** zero-advantage последовательности до `forward/backward`.

---

## Test-Time Compute Scaling: когда думать дольше, а когда — параллельно

Раньше единственной осью качества был размер модели и претрейн-бюджет. Теперь появилась вторая ось — **вычисления во время инференса (test-time compute)**, которая работает в двух ортогональных измерениях:

1. **Последовательное масштабирование (Sequential / Thinking):** одна длинная цепочка рассуждений `<think>...</think>` с самопроверкой и поиском ошибок. Хорошо работает на задачах с глубокими зависимостями (архитектурный рефакторинг, отладка гонок, математические доказательства).
   - **Управление бюджетом (Reasoning Effort):** как описано в CS329Z (`lecture02.pdf`), современные модели позволяют управлять глубиной размышления через параметр `reasoning_effort` (`low` / `medium` / `high`). В обучении это достигается либо штрафом за длину $\lambda$ (высокий $\lambda$ для `low`, низкий для `high`), либо ступенчатыми наградами в духе Kimi (`+1` верно, `0` неверно, `-1` неверно и превышен бюджет токенов), либо **multi-teacher distillation**.
2. **Параллельное масштабирование (Parallel / Repeated Sampling):** запускаем $N$ независимых генераций с $\tau > 0$ (вспоминаем **Copy-on-Write** из PagedAttention в главе 05 — префикс считается ровно один раз!).
   - **С верификатором (Best-of-$N$):** в *Large Language Monkeys* ([arXiv:2407.21787](https://arxiv.org/abs/2407.21787)) показано, что метрика `pass@N` продолжает расти на порядки до $N = 100\text{–}1000$ — модель *умеет* решить задачу, просто вероятность с первой попытки (`pass@1`) мала. Если у вас есть бесплатный верификатор (компилятор, pytest, JSON-валидатор, EXPLAIN SQL), **параллельное сэмплирование на дешёвой модели часто бьёт один дорогой reasoning-вызов и по точности, и по latency!**
   - **Без верификатора (Self-Consistency / Majority Vote):** ([arXiv:2203.11171](https://arxiv.org/abs/2203.11171)) берём ответ, который чаще всего встретился среди $N$ независимых прогонов (для классификации, извлечения сущностей, численных расчётов).

```mermaid
flowchart TD
    Q["Входной запрос"] --> Check{"Нужно ли глубокое рассуждение?"}
    Check -->|"Нет (классификация, CRUD, экстракция)"| Fast["Быстрая non-reasoning модель (low TTFT)"]
    Check -->|"Да"| Ver{"Есть дешёвый верификатор (тесты / SQL / AST)?"}
    Ver -->|"Да"| Par["Parallel Best-of-N (n=4..16, CoW prefix) + запуск тестов"]
    Ver -->|"Нет"| Seq["Sequential Reasoning (reasoning_effort=medium/high)"]
    Par -->|"Все N провалили тесты"| Seq
```

> [!TIP]
> **Практическое правило маршрутизации (cost-aware):** для бэкенд-сервисов держите **двухконтурную схему**. Не включайте `reasoning_effort=high` глобально — на простых запросах reasoning-модели страдают **overthinking** (сжигают 2000 токенов размышлений там, где достаточно 20, увеличивая TTFT и иногда даже *снижая* точность). Выставляйте явный `max_reasoning_tokens` / budget и роутите сложные кейсы каскадом.

---

## Практический разбор: архитектура и код

### 1. Ядро GRPO / Dr. GRPO / MaxRL / GSPO на PyTorch (по мотивам CS336 Assignment 5)

Обратите внимание, насколько компактна реальная математика GRPO: никаких сложных actor-critic графов — весь цикл инференса крутится в отдельном **vLLM-сервере**, а веса после каждого шага прилетают через NCCL.

```python
import torch
from typing import Literal

def compute_group_advantages(
    raw_rewards: torch.Tensor,  # shape: (B * G,)
    group_size: int,
    variant: Literal["grpo", "dr_grpo", "maxrl", "rft"] = "dr_grpo",
    eps: float = 1e-6,
) -> torch.Tensor:
    groups = raw_rewards.view(-1, group_size)  # (B, G)
    if variant == "rft":
        # Только положительные примеры (SFT по верным rollouts)
        return (groups > 0).float().view(-1)

    mean = groups.mean(dim=1, keepdim=True)
    centered = groups - mean
    if variant == "grpo":
        std = groups.std(dim=1, keepdim=True)  # torch.std с Bessel correction
        return (centered / (std + eps)).view(-1)
    if variant == "dr_grpo":
        # Без деления на std — несмещённая оценка ожидаемой награды
        return centered.view(-1)
    if variant == "maxrl":
        # Деление на среднее усиливает вклад сложных задач (малый mean)
        return (centered / (mean + eps)).view(-1)
    raise ValueError(f"Unknown variant: {variant}")


def compute_pg_loss(
    policy_log_probs: torch.Tensor,     # (N, T)
    advantages: torch.Tensor,           # (N,)
    response_mask: torch.Tensor,        # (N, T) -> 1 на токенах ответа, 0 на prompt/pad
    old_log_probs: torch.Tensor | None = None,
    mode: Literal["on_policy", "grpo_clip", "gspo"] = "on_policy",
    clip_eps: float = 0.2,              # Для GSPO обычно 3e-4!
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
        # Численно устойчивое среднее геометрическое по длине ответа: exp(mean(log_ratio))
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
        # Dr. GRPO: деление на глобальную константу убирает length bias
        return masked.sum() / norm_const
    # Классический GRPO: сначала среднее по длине последовательности, затем по батчу
    seq_lens = response_mask.sum(dim=1).clamp(min=1.0)
    return (masked.sum(dim=1) / seq_lens).mean()
```

### 2. Архитектура распределённого цикла RLVR

В продакшне и в CS336 Assignment 5 обучение и генерация **разнесены на разные GPU**:
- **Training GPU (PyTorch / FSDP):** считает `old_log_probs` / `policy_log_probs` и делает шаг AdamW (с gradient accumulation и `max_grad_norm=1.0`).
- **Rollout GPU (vLLM Server):** генерирует $B \times G$ траекторий (в Assignment 5: `rollout_batch_size=256`, `group_size=8`, то есть 32 промпта × 8 ответов, `temp=1.0`, `stop=["</answer>"]`).
- **Weight Sync (NCCL):** после обновления весов они копируются в vLLM, и KV-кэши (зависящие от старых весов) сбрасываются.

```mermaid
flowchart LR
    DB["Пул задач (prompts + unit tests / ground truth)"] --> VLLM["vLLM Rollout Server (GPU 1..N)"]
    VLLM -->|"B x G ответов"| GR["Verifier / Sandbox (pytest, SQL, math parser)"]
    GR -->|"Награды r in {0,1} (фильтр std=0)"| TR["Policy Trainer (PyTorch/FSDP, GPU 0)"]
    TR -->|"NCCL weight sync + reset KV cache"| VLLM
```

---

## Мост к мультимодальности: как картинки, видео и аудио попадают в LLM

Из CS336 `lecture_17.py` вытекает главный архитектурный факт современных мультимодальных моделей (VLM / Omni): **трансформер понимает только последовательность токенов** (дискретных или непрерывных). Значит, всё сводится к тому, как закодировать картинку, скан PDF или кадр видео в векторную последовательность — и сколько это будет стоить вашему бэкенду.

### Основные архитектурные паттерны

1. **Контрастивный энкодер (CLIP / SigLIP):**
   - **CLIP** ([arXiv:2103.00020](https://arxiv.org/abs/2103.00020)) учится выравнивать изображения (через ViT, например `ViT-L/14@336px` — патчи $14\times 14$ пикселей) и подписи в общем пространстве через `softmax` по огромному батчу (32K пар).
   - **SigLIP** ([arXiv:2303.15343](https://arxiv.org/abs/2303.15343)) заменяет дорогой batch-wide softmax на независимую бинарную сигмоиду — отвязывая loss от размера батча (на WebLI обучалась за 5 дней на 32 TPUv4 вместо 10 дней на 256 TPUv3 у CLIP).
2. **Склеенный VLM-шаблон: `Vision Encoder → Projector → LLM`:**
   - **LLaVA / OneVision** ([arXiv:2304.08485](https://arxiv.org/abs/2304.08485)): берёт признаки из CLIP/SigLIP, проецирует линейным слоем (или 2-слойным MLP) в размерность эмбеддингов LLM. Проблема фиксированного crop $336\times 336$ (теряется мелкий текст на OCR!) решается **AnyRes**: высокое изображение режется на сетку тайлов и кодируется частями.
   - **Qwen2-VL / Qwen3-VL** ([arXiv:2409.12191](https://arxiv.org/abs/2409.12191), [arXiv:2511.21631](https://arxiv.org/abs/2511.21631)): вводят **динамическое разрешение** (каждый патч $224\times 224$ кодируется ViT/14, затем соседние $2\times 2$ сжимаются до $66$ токенов), **MRoPE / Interleaved MRoPE** (позиционные эмбеддинги, кодирующие время, ширину и высоту чередующимся шаблоном `[t w h t w h...]`), явные временные метки для видео и **DeepStack** (инжекция визуальных признаков сразу в несколько слоёв LLM).
3. **Нативно-единая дискретная модель (Chameleon / Omni):**
   - **Chameleon** ([arXiv:2405.09818](https://arxiv.org/abs/2405.09818)) кодирует изображения в дискретные токены через **VQ-VAE** (картинка $512\times 512$ → $1024$ токена из словаря $8192$). Преимущество — одна модель может и *читать*, и *генерировать* картинки. Недостаток — потери на дискретизации (хуже OCR) и нестабильность обучения из-за разной энтропии текста и изображений (требуются **QK-norm** и **z-loss**). Поэтому фронтир часто сочетает непрерывные энкодеры на вход и диффузионные декодеры на выход.

### Что это значит для бэкенд-payload и стоимости

| Тип payload | Типичная цена в токенах | Инженерное следствие |
| :--- | :---: | :--- |
| Скриншот / UI-страница (высокое разрешение, OCR) | ~700 – 2 500 токенов | Сжимайте/ресайзите до разумного DPI на клиенте; для PDF иногда дешевле текстовый слой + OCR только для таблиц/графиков |
| 10-страничный скан договора | ~10 000 – 25 000 токенов | Резкий скачок **TTFT** и **KV-кэша** (вспомните главу 05!) + нагрузка на vision-encoder (доп. prefill latency) |
| Видео 1 минута @ 2 FPS | до ~16 384 токенов (кап Qwen2-VL) | Не шлите сырое 30 FPS видео; сэмплируйте редкие кадры или детектор смены сцен до вызова модели |

> [!NOTE]
> В мультимодальных API изображения почти всегда ломают бюджет не *ценой за пиксель*, а **невидимым раздуванием input/prefill токенов**. Всегда логируйте `usage.prompt_tokens` отдельно по текстовой и визуальной части и выставляйте явный cap на разрешение (`detail: low/high` или `max_pixels`).

---

## Подводные камни, trade-offs и режимы отказа

- **Reward hacking в RLVR всё ещё существует:** если верификатор проверяет только `regex` первого числа или слабые unit-тесты, модель быстро научится хардкодить ответ под тесты или писать `return True` (reward hacking через баг грейдера). Держите held-out приватный набор тестов для валидации.
- **Сверхвысокая дисперсия RL-запусков:** в CS336 Assignment 5 прямо требуют гонять каждый эксперимент минимум на **4 random seeds** с доверительными интервалами — по одному удачному прогону нельзя судить об алгоритме.
- **Схлопывание энтропии (Entropy Collapse):** при слишком большом learning rate или агрессивном клиппинге модель за пару десятков шагов схлопывается к одному шаблонному стилю рассуждений — перестаёт исследовать и выходит на плато. Всегда логируйте **per-token entropy** и **clip fraction**.
- **Несовпадение лог-вероятностей между vLLM и PyTorch:** из-за разных CUDA-кернелов (FlashAttention vs FP8 KV) значения `old_log_probs` из инференса могут отличаться от train-прохода — в assignment5 их специально пересчитывают единым forward-проходом на training-модели.
- **SFT забывает базовые способности (catastrophic forgetting):** дообучение маленькой выборкой без подмешивания general/replay данных ломает умение следовать базовым инструкциям и вызывать tools.

---

## Ключевые выводы (Cheat Sheet)

- **Три стадии не взаимозаменяемы:** Pretrain даёт *знания*, Mid-training — *профиль домена и длинный контекст*, SFT — *формат и протокол*, RL — *точность и рассуждения*.
- **RLHF страдает от reward hacking, DPO — от оффлайн-ограничений, RLVR — свободен от прокси-модели**, если есть надёжный программный верификатор (тесты, компилятор, SQL, символьная проверка).
- **GRPO выкидывает critic-модель**, заменяя её средним по группе из $G$ сэмплов, что экономит целую копию весов в VRAM.
- **В продакшн-RL не берите ванильный GRPO вслепую:** деление на $|y|$ вносит length bias (поощряет воду в неверных ответах). Смотрите на **Dr. GRPO** (константная нормализация, без std), **MaxRL** (упор на сложные задачи) и **GSPO** (стабильный sequence-level clipping для off-policy).
- **Test-time compute = два рычага:** *sequential CoT* (для сложных многошаговых проблем) и *parallel Best-of-$N$ / Self-Consistency* (часто быстрее и дешевле при наличии автотестов).
- **Управляйте reasoning budget явно:** глобальный `reasoning_effort=high` вызывает overthinking и убивает latency SLO.
- **Мультимодальность = лишние токены в prefill и KV-кэше:** всегда ограничивайте разрешение картинок и FPS видео на стороне бэкенда.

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
