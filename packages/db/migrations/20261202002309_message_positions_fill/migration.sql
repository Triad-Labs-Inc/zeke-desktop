-- Gives every existing message its position (`messagePositions.ts` says the
-- rules), in one statement, then each history copy its top position, and
-- makes `position` NOT NULL, all under one lock of `messages`: Alchemy commits
-- each migration on its own, so an older Worker's insert between this fill
-- and the next migration would leave a null there and stop the deploy. With
-- the lock held through the NOT NULL, such an insert waits, then fails (an
-- accepted risk). The lock is ACCESS EXCLUSIVE, so an older Worker that read
-- `messages` and then writes cannot deadlock with it; reads wait a few
-- milliseconds on a tiny table. The next migration repeats the NOT NULL, harmlessly, and
-- adds the unique index. Safe to run twice: the positions are worked out from
-- the rows alone, and a row that already holds its own is left as it is.
--
-- Rows outside a copy's band (every row but the copied rows of a copy that
-- still exists, so a copied row whose copy went with its link row too), per
-- channel in sequence order: row i (0, 1, 2, …) takes
-- pos_i = greatest(c_i, pos_{i-1} + 2), c_i = 2 * created_µs + 1, pos_{-1} = -1.
-- With q_i = pos_i - 2i, q_i = greatest(c_i - 2i, q_{i-1}), a running maximum
-- starting at 1, so pos_i = 2i + greatest(1, max(c_j - 2j) for j ≤ i).
--
-- A copied row in a band takes least(2 * ts_µs, top - 1), top being the
-- position of its copy's top row, ts_µs its exact Slack time, which its
-- sequence names (boundary - (copy.top - 1 - sequence)). Rows wanting a
-- slot already taken step down by 2: per channel, ordered by the slot
-- wanted, highest first, and on a tie the later sequence first,
-- pos_k = least(w_k, pos_{k-1} - 2); with p_k = pos_k + 2k that is a running
-- minimum, pos_k = min(w_j + 2j for j ≤ k) - 2k. Only band rows are even, so
-- they step only past each other.
--
-- It and the next migration take write locks on `messages`: fine for a small
-- table; a large one would need a staged approach.
lock table messages in access exclusive mode;
--> statement-breakpoint
with band as (
  select message.id, message.channel_id, message.sequence, copy.top,
    split_part(copy.boundary_ts, '.', 1)::bigint * 1000000
      + rpad(split_part(copy.boundary_ts, '.', 2), 6, '0')::bigint as boundary_us
  from messages as message
  join slack_history_copies as copy
    on copy.workspace_id = message.workspace_id
      and copy.channel_id = message.channel_id
      and copy.boundary_ts is not null
      and message.sequence < copy.top
      -- 2^44, the band a link reserves (`historyBand`).
      and message.sequence > copy.top - 17592186044416
  where message.slack_history
),
outside as (
  select message.id, message.channel_id, message.sequence,
    2 * (extract(epoch from message.created_at) * 1000000)::bigint + 1 as c,
    row_number() over (partition by message.channel_id order by message.sequence) - 1 as i
  from messages as message
  where not exists (select 1 from band where band.id = message.id)
),
outside_placed as (
  select id, channel_id, sequence,
    2 * i + greatest(1, max(c - 2 * i) over (partition by channel_id order by sequence
      rows between unbounded preceding and current row)) as position
  from outside
),
band_wanted as (
  select band.id, band.channel_id, band.sequence,
    least(2 * (band.boundary_us - (band.top - 1 - band.sequence)), top_row.position - 1) as w
  from band
  join outside_placed as top_row
    on top_row.channel_id = band.channel_id and top_row.sequence = band.top
),
band_ranked as (
  select id, channel_id, w,
    row_number() over (partition by channel_id order by w desc, sequence desc) - 1 as k
  from band_wanted
),
band_placed as (
  select id,
    min(w + 2 * k) over (partition by channel_id order by k
      rows between unbounded preceding and current row) - 2 * k as position
  from band_ranked
),
placed as (
  select id, position from outside_placed
  union all
  select id, position from band_placed
)
update messages as message set position = placed.position
from placed
where message.id = placed.id and message.position is distinct from placed.position;
--> statement-breakpoint
update slack_history_copies as copy set top_position = top_row.position
from messages as top_row
where copy.failure is distinct from 'no-room'
  and top_row.channel_id = copy.channel_id
  and top_row.sequence = copy.top
  and copy.top_position is distinct from top_row.position;
--> statement-breakpoint
alter table messages alter column position set not null;
