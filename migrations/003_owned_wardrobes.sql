CREATE TABLE lp_wardrobes (
    user_id text PRIMARY KEY CHECK (length(user_id) > 0),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0)
);

CREATE TABLE lp_wardrobe_garments (
    user_id text NOT NULL,
    garment_id text NOT NULL CHECK (garment_id ~ '^[A-Za-z0-9-]{1,64}$'),
    ordinal integer NOT NULL CHECK (ordinal >= 0),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    category text NOT NULL CHECK (category IN ('top', 'bottom', 'one-piece', 'shoes', 'layer')),
    color text NOT NULL CHECK (length(color) BETWEEN 1 AND 40),
    occasion text NOT NULL CHECK (occasion IN ('casual', 'work', 'workout', 'any')),
    available boolean NOT NULL,
    PRIMARY KEY (user_id, garment_id),
    UNIQUE (user_id, ordinal),
    UNIQUE (user_id, garment_id, category, available),
    FOREIGN KEY (user_id) REFERENCES lp_wardrobes (user_id) ON DELETE CASCADE
);

CREATE TABLE lp_wardrobe_outfits (
    user_id text NOT NULL,
    outfit_id text NOT NULL CHECK (outfit_id ~ '^[A-Za-z0-9-]{1,64}$'),
    ordinal integer NOT NULL CHECK (ordinal >= 0),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    PRIMARY KEY (user_id, outfit_id),
    UNIQUE (user_id, ordinal),
    FOREIGN KEY (user_id) REFERENCES lp_wardrobes (user_id) ON DELETE CASCADE
);

CREATE TABLE lp_wardrobe_outfit_slots (
    user_id text NOT NULL,
    outfit_id text NOT NULL,
    slot text NOT NULL CHECK (slot IN ('top', 'bottom', 'onePiece', 'shoes', 'layer')),
    garment_id text NOT NULL,
    category text NOT NULL CHECK (category = CASE slot
        WHEN 'onePiece' THEN 'one-piece' ELSE slot END),
    available boolean NOT NULL CHECK (available),
    PRIMARY KEY (user_id, outfit_id, slot),
    UNIQUE (user_id, outfit_id, garment_id),
    FOREIGN KEY (user_id, outfit_id)
        REFERENCES lp_wardrobe_outfits (user_id, outfit_id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, garment_id, category, available)
        REFERENCES lp_wardrobe_garments (user_id, garment_id, category, available) ON DELETE RESTRICT
);
