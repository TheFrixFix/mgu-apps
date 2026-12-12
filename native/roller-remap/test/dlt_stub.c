// SPDX-License-Identifier: GPL-3.0-or-later
/* A no-op libdlt.so.2 for the tests: the five DLT functions the car's libvsomeip3 imports. Ubuntu 18.04 has no
 * libdlt. Each returns DLT_RETURN_OK (0). */
int dlt_log_string(void) { return 0; }
int dlt_register_context(void) { return 0; }
int dlt_register_context_ll_ts(void) { return 0; }
int dlt_unregister_context(void) { return 0; }
int dlt_user_trace_network_segmented(void) { return 0; }
