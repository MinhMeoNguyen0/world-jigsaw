CREATE TABLE game_public_names (
    subject_id UUID PRIMARY KEY REFERENCES game_subjects(subject_id),
    display_name TEXT NOT NULL UNIQUE
);
