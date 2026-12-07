// Routes: the help pages (src/*.md).
import fs from 'fs/promises';
import path from 'path';
import { ROOT } from '../../scripts/taskStore.js';
import { marked } from 'marked';
import express from 'express';

const router = express.Router();

// Help topics are the .md files in src/. Only those names are accepted, so the topic can't point
// at other files or carry HTML into the page.
async function helpTopics() {
    const entries = await fs.readdir(path.join(ROOT, "src"), { withFileTypes: true });
    return entries.filter(e => e.isFile() && e.name.endsWith('.md')).map(e => e.name.slice(0, -3)).filter(n => /^[A-Za-z0-9_-]+$/.test(n));
}
router.get("/help", async (req, res) => {
    const value = req.query.topic;
    if (value !== undefined && (typeof value !== 'string' || (value !== '' && !(await helpTopics()).includes(value)))) {
        return res.status(400).send({ err: "400 - bad request" });
    }

    if (value === undefined || value === "" || value == "help") {
        let data = await fs.readFile(path.join(ROOT, "src", `help.md`), "utf-8");
        let htmlContent = marked.parse(data);
        htmlContent += "<hr>\n<h3>3 - Follow these links</h3>\n<ul>";
        for (const el of await helpTopics()) {
            htmlContent += `<li><a href="/help?topic=${el}">${el}</a></li>\n`;
        }
        htmlContent += "</ul>\n<hr>"
        
        return res.send(`
            <!doctype html>
            <html>
            <head>
                <meta charset="utf-8"/>
                <title>help</title>
            </head>
            <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/simpledotcss@2/simple.min.css">
            <body>
                <div id="content">
                    ${htmlContent}             
                </div>
                <style>
                    #content{
                        max-width: 100% !important;
                        width: 100% !important;
                    }
                </style>
            </body>
            </html>
        `);
    }
    try {
        const filePath = path.join(ROOT, "src", `${value}.md`);
        const data = await fs.readFile(filePath, "utf-8");

        const htmlContent = marked.parse(data);

        return res.send(`
            <!doctype html>
            <html>
            <head>
                <meta charset="utf-8"/>
                <title>${value}</title>
            </head>
            <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/simpledotcss@2/simple.min.css">
            <body>
                <div id="content">${htmlContent}</div>
                <style>
                    #content{
                        max-width: 100% !important;
                        width: 100% !important;
                    }
                </style>
            </body>
            </html>
        `);
    } catch (err) {
        if (err && err.code === "ENOENT") {
            return res.send({ err: "400 - bad request" }); 
        }
        throw err;
    }
})

export default router;
