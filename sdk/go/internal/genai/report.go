package genai

import "log/slog"

func report(err error) { slog.Debug("openlit: could not record", "error", err) }
