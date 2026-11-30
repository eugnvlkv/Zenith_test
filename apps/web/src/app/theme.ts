import { createTheme } from "@mui/material/styles";

export const theme = createTheme({
  // Skeletons and spinners stop animating for users who ask the OS for reduced motion.
  motion: { reducedMotion: "system" },
  // A clear focus ring on every control when it is reached with the keyboard.
  focusVisible: true,
  typography: {
    // System fonts: no font download, no layout shift when a web font arrives.
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif',
    button: { textTransform: "none" },
  },
});
