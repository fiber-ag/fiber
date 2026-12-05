-- What the code checks dropped from an agent's answer, one reason per broken part. Null: the agent stores no drops.
alter table llm_calls add column dropped text[];
