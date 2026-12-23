-- Who made each list, so deleting an account can delete the lists that person created.
ALTER TABLE lists ADD COLUMN user_id INTEGER REFERENCES users(id);

-- Nobody recorded this before, so existing lists count as the group owner's.
UPDATE lists SET user_id = (SELECT owner_id FROM groups WHERE groups.id = lists.group_id);
