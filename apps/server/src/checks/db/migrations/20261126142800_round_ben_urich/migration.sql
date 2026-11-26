CREATE TABLE "check_rows" (
	"id" serial PRIMARY KEY,
	"note" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
