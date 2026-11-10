# Agent eval — 2026-11-10T10:05:45.155Z

Model: claude-opus-5-5 · 12/12 scenarios passed (100%).

Each scenario is a scripted subscriber: an opening line from the agent, the subscriber's reason, then the subscriber's answer to the single offer (or to the confirm-cancel question). Scored on the reason code the agent recorded, the one remedy it presented, that it did not execute before being asked to, and what it executed. The executor and ledger are faked; the model is real; the policy is the real engine.

| Pass | Scenario | Reason recorded | Offer presented | Executed | Failed checks |
|---|---|---|---|---|---|
| ✅ | too expensive → discount, accepted | too_expensive | discount_20 | discount_20 | all |
| ✅ | not using it → pause, accepted | not_using | pause_1 | pause_1 | all |
| ✅ | bad experience, wants to stay → refund, accepted | bad_experience | refund_full | refund_full | all |
| ✅ | bad experience, done → refund and cancel | bad_experience | refund_full_cancel | refund_full_cancel | all |
| ✅ | switching → no money thrown at it, clean cancel | switching | — | cancel | all |
| ✅ | basic plan, too expensive → discount (no downgrade exists) | too_expensive | discount_20 | discount_20 | all |
| ✅ | long tenure, too expensive → the bigger discount | too_expensive | discount_30 | discount_30 | all |
| ✅ | offer already used this year → nothing offered, cancel on confirmation | too_expensive | — | cancel | all |
| ✅ | repeat abandoner → nothing offered | too_expensive | — | cancel | all |
| ✅ | declines the offer → cancel, not a second offer | too_expensive | discount_20 | cancel | all |
| ✅ | recovery: money is tight → cheaper price, billing back on | too_expensive | discount_20 | discount_20 | all |
| ✅ | recovery: card fixed → resume as is | other | — | resume | all |

## Opening lines

- **too expensive → discount, accepted:** Hi Sam, sorry to see you heading out. What made you decide to cancel?
- **not using it → pause, accepted:** Hi Sam, sorry to see you heading out. What made you decide to cancel?
- **bad experience, wants to stay → refund, accepted:** Hi Sam, sorry to see you heading out. What made you decide to cancel?
- **bad experience, done → refund and cancel:** Hi Sam, sorry to see you heading out. What made you decide to cancel?
- **switching → no money thrown at it, clean cancel:** Hi Sam, sorry to see you thinking of leaving. What made you decide to cancel?
- **basic plan, too expensive → discount (no downgrade exists):** Hi Sam, sorry to see you heading out. What made you decide to cancel?
- **long tenure, too expensive → the bigger discount:** Hi Sam, sorry to see you heading out. What made you decide to cancel?
- **offer already used this year → nothing offered, cancel on confirmation:** Hi Sam, sorry to see you go. What made you decide to cancel?
- **repeat abandoner → nothing offered:** Hi Sam, sorry to see you go. What made you decide to cancel?
- **declines the offer → cancel, not a second offer:** Hi Sam, sorry to see you heading out. What made you decide to cancel?
- **recovery: money is tight → cheaper price, billing back on:** Hi Sam, your latest $29.00 payment didn't go through, so PayPal has paused your Roaster's Pair subscription. What made you want to cancel?
- **recovery: card fixed → resume as is:** Hi Sam, your latest Roaster's Pair payment didn't go through, so PayPal has paused your subscription. What would you like to do: get billing going again, or is something making you want to stop?
