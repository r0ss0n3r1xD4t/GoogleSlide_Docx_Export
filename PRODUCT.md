# Product

## Register

product

## Users

Students who need a simple way to export one or more Google Slides and Google Docs files from their browser without running command-line tools. They are likely working on coursework, lecture materials, or study documents and need the export process to feel clear and low-friction.

## Product Purpose

The extension converts selected Google Slides and Google Docs tabs into local Office files. Google Slides exports to PPTX through `/htmlpresent`; Google Docs exports to DOCX through `/mobilebasic`. Multiple files can run in parallel with a safe concurrency limit. Success means a student can select open files once, understand both overall and per-file progress, close the popup if needed, and receive every output without learning the underlying pipeline.

## Brand Personality

Friendly, clear, practical. The interface should feel approachable and easy to understand, with restrained visual styling and no unnecessary decoration.

## Anti-references

Avoid loud colors, complex dashboards, technical-console-first UI, vague loading spinners, and interfaces that hide the current step or which file failed. Do not make the extension feel like a developer-only tool.

## Design Principles

- Make the export path obvious: Slides to PPTX and Docs to DOCX.
- Make selecting one or many open Google files quick and reversible.
- Show overall and per-file progress in plain language, including queued, opening, reading, downloading, converting, completed, and failed states.
- Keep the interface compact enough for a browser popup while preserving readable text and clear controls.
- Use a bounded concurrency limit so parallel export remains reliable on typical student devices.

## Accessibility & Inclusion

No special requirements beyond a solid default: readable text, strong contrast, visible focus states, status text that does not rely on color alone, keyboard-operable file selection, and reduced-motion-safe transitions.
