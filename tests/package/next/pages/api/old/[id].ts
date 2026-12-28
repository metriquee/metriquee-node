import type { NextApiRequest, NextApiResponse } from "next";

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.query.id === "bad") throw new Error("api failed");
  res.json({ id: req.query.id });
}
