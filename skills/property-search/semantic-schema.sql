CREATE TABLE idx_property_embeddings (
  listing_id INT NOT NULL,
  source_listing_id VARCHAR(255) NOT NULL,
  content_hash CHAR(64) NOT NULL,
  model VARCHAR(100) NOT NULL,
  embedding LONGTEXT NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (listing_id),
  KEY idx_property_embeddings_model_listing (model, listing_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
